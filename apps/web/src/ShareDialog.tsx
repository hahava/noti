import { useEffect, useState } from "react";
import { workspaceApi, type PageShare } from "./api";

type Level = "view" | "edit";

/** 페이지 공유 설정 (주인만 연다). 바꿀 때마다 바로 저장한다. 하위 페이지도 같이 공유된다. */
export function ShareDialog({ pageId, pageTitle, onClose }: { pageId: string; pageTitle: string; onClose: () => void }) {
  const [shares, setShares] = useState<PageShare[] | null>(null);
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
        setUsers(userRes.users);
      })
      .catch((err) => alive && setError(err instanceof Error ? err.message : "공유 정보를 불러오지 못했습니다."));
    return () => {
      alive = false;
    };
  }, [pageId]);

  const save = async (next: Array<{ userId: string; level: Level }>) => {
    setBusy(true);
    setError(null);
    try {
      setShares((await workspaceApi.setPageShares(pageId, next)).shares);
    } catch (err) {
      setError(err instanceof Error ? err.message : "공유를 바꾸지 못했습니다.");
    } finally {
      setBusy(false);
    }
  };
  const current = (shares ?? []).map(({ userId, level }) => ({ userId, level }));
  const candidates = users.filter((user) => !current.some((share) => share.userId === user.id));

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
          {shares !== null && shares.length === 0 ? <p className="trash-modal__empty">아직 나만 보는 페이지입니다.</p> : null}
          {shares?.map((share) => (
            <div className="trash-modal__item" key={share.userId}>
              <div className="trash-modal__details">
                <strong>{share.displayName}</strong>
                <span>@{share.username}</span>
              </div>
              <select
                className="share-modal__level"
                value={share.level}
                disabled={busy}
                aria-label={`${share.displayName} 권한`}
                onChange={(event) => {
                  const value = event.target.value;
                  void save(
                    value === "remove"
                      ? current.filter((item) => item.userId !== share.userId)
                      : current.map((item) => (item.userId === share.userId ? { ...item, level: value as Level } : item)),
                  );
                }}
              >
                <option value="view">보기</option>
                <option value="edit">편집</option>
                <option disabled>──────</option>
                <option value="remove">공유 해제</option>
              </select>
            </div>
          ))}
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
                void save([...current, { userId: pick, level: pickLevel }]);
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
