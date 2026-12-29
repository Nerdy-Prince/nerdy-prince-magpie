// The worker reports live deltas before their throttled storage snapshots arrive.
// Never write these presentation-only high water marks back into resume data.
const n = (v) => Number.isFinite(+v) && +v > 0 ? +v : 0;

export function reconcileJob(prev, next) {
  if (!prev || prev.id !== next.id) return next;
  const delta = n(next.revision) - n(prev.revision);
  if (delta < 0 || (delta === 0 && prev.state === "done" && next.state !== "done")) return prev;
  if (delta > 0 && next.state === "queued") return next;
  const progress = { ...prev.progress, ...next.progress };
  for (const key of ["segmentsDone", "bytesReceived", "percent"]) {
    progress[key] = Math.max(n(prev.progress?.[key]), n(progress[key]));
  }
  for (const key of ["segmentsTotal", "bytesTotal"]) {
    progress[key] = n(progress[key]) || n(prev.progress?.[key]);
  }
  return { ...next, progress };
}

export function jobPercent(job) {
  if (job.state === "done") return 100;
  if (job.live) return null;
  const p = job.progress || {};
  const total = n(p.segmentsTotal) || n(job.segmentsTotal);
  const size = n(p.bytesTotal) || n(job.totalBytes);
  // Transfer completion is not file completion: verification and save can fail.
  if (total) return Math.min(99, 100 * (n(p.segmentsDone) || n(job.segmentsDone)) / total);
  if (size) return Math.min(99, 100 * (n(p.bytesReceived) || n(job.bytes)) / size);
  return n(p.percent) ? Math.min(99, n(p.percent)) : null;
}
