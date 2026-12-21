import { useSyncExternalStore } from "react";
import { HocuspocusProvider, WebSocketStatus, type HocuspocusProviderConfiguration } from "@hocuspocus/provider";

/**
 * 서버 연결 상태 (정책: 연결이 끊기면 즉시 편집을 잠가 저장 못 할 내용이 생기지 않게 한다).
 * - 끊김 신호: 브라우저 오프라인, 실시간(협업) 연결 끊김, 저장 요청의 네트워크 실패. 하나라도 있으면 offline.
 * - 재시도는 3번까지만 (서버가 다시 뜰 때 모든 창이 한꺼번에 몰리지 않게). 그 뒤는 「다시 연결」 버튼으로.
 */
export type ConnectionState = { offline: boolean; gaveUp: boolean };

export const MAX_RETRIES = 3;
/** 재시도 간격(ms). 실제로는 ±20% 흔들어 여러 창이 같은 순간에 붙지 않게 한다 */
export const RETRY_DELAYS = [2000, 5000, 10000];

const down = new Set<string>();
const reconnectors = new Set<() => void>();
const providers = new Set<HocuspocusProvider>();
const listeners = new Set<() => void>();
let gaveUp = false;
let snapshot: ConnectionState = { offline: false, gaveUp: false };
let seq = 0;

function emit() {
  const offline = down.size > 0;
  if (!offline) gaveUp = false;
  if (offline === snapshot.offline && gaveUp === snapshot.gaveUp) return;
  snapshot = { offline, gaveUp };
  listeners.forEach((listener) => listener());
}

export function markDown(source: string) {
  down.add(source);
  emit();
}

export function markUp(source: string) {
  down.delete(source);
  emit();
}

/** 자동 재시도를 다 썼다 → 「다시 연결」 버튼을 보인다 */
export function markGaveUp() {
  gaveUp = true;
  emit();
}

export function onReconnect(fn: () => void): () => void {
  reconnectors.add(fn);
  return () => reconnectors.delete(fn);
}

/** 「다시 연결」: 모든 연결과 밀린 저장을 한 번씩 다시 시도한다 (각자 다시 3번까지) */
export function reconnectNow() {
  gaveUp = false;
  emit();
  reconnectors.forEach((fn) => fn());
}

export function jitter(ms: number): number {
  return Math.round(ms * (0.8 + Math.random() * 0.4));
}

/** 서버에 아직 올라가지 않은 실시간 편집이 있는지 (창 닫기 경고용) */
export function hasUnsyncedCollabChanges(): boolean {
  for (const provider of providers) if (provider.hasUnsyncedChanges) return true;
  return false;
}

export const connectionState = (): ConnectionState => snapshot;

export function useConnection(): ConnectionState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
  );
}

/** 협업 연결을 만든다: 재시도 3번 제한 + 연결 상태 반영 + 「다시 연결」 대상 등록 */
export function createCollabProvider(config: HocuspocusProviderConfiguration & { url: string }): HocuspocusProvider {
  // url 을 주면 provider 가 이 설정 그대로 자기 소켓을 만든다 (재시도 옵션은 타입에만 빠져 있음)
  const provider = new HocuspocusProvider({
    delay: RETRY_DELAYS[0],
    factor: 2.5,
    minDelay: 1000,
    maxDelay: RETRY_DELAYS[RETRY_DELAYS.length - 1],
    maxAttempts: MAX_RETRIES,
    jitter: true,
    ...config,
  } as unknown as HocuspocusProviderConfiguration);
  const key = `collab:${++seq}`;
  providers.add(provider);
  provider.on("status", ({ status }: { status: WebSocketStatus }) => {
    if (status === WebSocketStatus.Connected) markUp(key);
    else if (status === WebSocketStatus.Disconnected) markDown(key);
  });
  provider.configuration.websocketProvider.on("maxAttemptsFailed", markGaveUp);
  const off = onReconnect(() => void provider.connect());
  provider.on("destroy", () => {
    off();
    providers.delete(provider);
    markUp(key);
  });
  return provider;
}

if (typeof window !== "undefined") {
  if (navigator.onLine === false) down.add("network");
  snapshot = { offline: down.size > 0, gaveUp: false };
  window.addEventListener("offline", () => markDown("network"));
  window.addEventListener("online", () => {
    markUp("network");
    reconnectNow();
  });
}
