import { useEffect, useState } from "react";
import { workspaceApi, type InheritedShare, type PageShare } from "./api";

type Level = "view" | "edit";
type Stored = PageShare["level"];

/**
 * 페이지 공유 설정 (주인만 연다). 바꿀 때마다 바로 저장한다. 하위 페이지도 같이 공유된다.
 * 하위 페이지에서는 상위에서 물려받은 사람도 보여 주고, 이 페이지부터 권한을 바꾸거나 뺄 수 있다.
 */
export function ShareDialog({ pageId, pageTitle, onClose }: { pageId: string; pageTitle: string; onClose: () => void }) {
  const [shares, setShares] = useState<PageShare[] | null>(null);
  const [inherited, setInherited] = useState<InheritedShare[]>([]);
  const [users, setUsers] = useState<Array<{ id: string; username: string; displayName: string }>>([]);
  const [pick, setPick] = useState("");
  const [pickLevel, setPickLevel] = useState<Level>("view");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    Promise.all([workspaceApi.getPageShares(pageId), workspaceApi.listUsers()])
      .then(([shareRes, userRes]) => {
        if (!alive) return;
        setShares(shareRes.shares);
        setInherited(shareRes.inherited ?? []);
        setUsers(userRes.users);
      })
      .catch((err) => alive && setError(err instanceof Error ? err.message : "공유 정보를 불러오지 못했습니다."));
    return () => {
      alive = false;
    };
  }, [pageId]);

  const save = async (next: Array<{ userId: string; level: Stored }>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await workspaceApi.setPageShares(pageId, next);
      setShares(result.shares);
      setInherited(result.inherited ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "공유를 바꾸지 못했습니다.");
    } finally {
      setBusy(false);
    }
  };
  const current = (shares ?? []).map(({ userId, level }) => ({ userId, level }));
  const setOwn = (userId: string, level: Stored | null) =>
    void save(level ? [...current.filter((item) => item.userId !== userId), { userId, level }] : current.filter((item) => item.userId !== userId));

  // 이 페이지에 따로 정한 사람 + 상위에서 물려받은 사람
  const people = [
    ...(shares ?? []).map((share) => ({ ...share, inherit: inherited.find((item) => item.userId === share.userId) })),
    ...inherited.filter((item) => !(shares ?? []).some((share) => share.userId === item.userId)).map((item) => ({ ...item, inherit: item, own: false as const })),
  ];
  const candidates = users.filter((user) => !people.some((person) => person.userId === user.id));

  return (
    <div className="search-modal-backdrop" onClick={onClose}>
      <div className="search-modal trash-modal share-modal" role="dialog" aria-label="페이지 공유" onClick={(event) => event.stopPropagation()}>
        <div className="trash-modal__header">
          <div>
            <strong>「{pageTitle}」 공유</strong>
            <span>공유한 사람은 이 페이지와 하위 페이지를 「공유받은 페이지」에서 봅니다.</span>
          </div>
          <button type="button" className="ds-btn ds-btn--ghost" onClick={onClose} aria-label="공유 닫기">닫기</button>
        </div>
        {error && <p className="trash-modal__error" role="alert">{error}</p>}
        <div className="trash-modal__list">
          {shares === null && !error ? <p className="trash-modal__empty">불러오는 중…</p> : null}
          {shares !== null && people.length === 0 ? <p className="trash-modal__empty">아직 나만 보는 페이지입니다.</p> : null}
          {people.map((person) => {
            const ownLevel = "own" in person && person.own === false ? null : (person.level as Stored);
            const inherit = person.inherit;
            const value = ownLevel === "none" ? "remove" : (ownLevel ?? inherit?.level ?? "view");
            const note = inherit
              ? ownLevel === "none"
                ? `상위 「${inherit.fromTitle}」에서 공유됨 · 이 페이지부터 공유 안 함`
                : ownLevel
                  ? `상위 「${inherit.fromTitle}」와 다르게 설정됨`
                  : `상위 「${inherit.fromTitle}」에서 공유됨`
              : null;
            return (
              <div className="trash-modal__item" key={person.userId}>
                <div className="trash-modal__details">
                  <strong className={ownLevel === "none" ? "share-modal__blocked" : undefined}>{person.displayName}</strong>
                  <span>@{person.username}{note ? ` · ${note}` : ""}</span>
                </div>
                <select
                  className="share-modal__level"
                  value={value}
                  disabled={busy}
                  aria-label={`${person.displayName} 권한`}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (next === "inherit") setOwn(person.userId, null);
                    // 물려받은 사람은 여기부터 막고(none), 이 페이지에서만 공유한 사람은 그냥 지운다
                    else if (next === "remove") setOwn(person.userId, inherit ? "none" : null);
                    else setOwn(person.userId, next as Level);
                  }}
                >
                  <option value="view">보기</option>
                  <option value="edit">편집</option>
                  {inherit && ownLevel ? <option value="inherit">상위 설정 따르기 ({inherit.level === "edit" ? "편집" : "보기"})</option> : null}
                  <option disabled>──────</option>
                  <option value="remove">{ownLevel === "none" ? "공유 안 함" : "공유 해제"}</option>
                </select>
              </div>
            );
          })}
        </div>
        {shares !== null && (
          <div className="share-modal__add">
            <select value={pick} disabled={busy || candidates.length === 0} onChange={(event) => setPick(event.target.value)} aria-label="공유할 사람">
              <option value="">{candidates.length === 0 ? "공유할 사람이 없습니다" : "공유할 사람 고르기…"}</option>
              {candidates.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.displayName} (@{user.username})
                </option>
              ))}
            </select>
            <select
              className="share-modal__level"
              value={pickLevel}
              disabled={busy || candidates.length === 0}
              onChange={(event) => setPickLevel(event.target.value as Level)}
              aria-label="줄 권한"
            >
              <option value="view">보기</option>
              <option value="edit">편집</option>
            </select>
            <button
              type="button"
              className="ds-btn ds-btn--primary ds-btn--sm"
              disabled={busy || !pick}
              onClick={() => {
                setOwn(pick, pickLevel);
                setPick("");
              }}
            >
              공유
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
