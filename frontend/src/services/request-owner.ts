// Whose request an event broadcast to every dashboard belongs to (BUGS-R0 2a,
// 3a). A screen reacts only to its own request_id. Before the dispatch has
// returned the id, events are kept ("pending") and replayed then: a fast
// failure can come back before the HTTP reply.
export function requestEventOwner(
  eventRequestId: unknown,
  ownRequestId: string | null,
): "mine" | "other" | "pending" {
  if (typeof eventRequestId !== "string" || eventRequestId === "") return ownRequestId ? "mine" : "pending";
  if (ownRequestId === null) return "pending";
  return eventRequestId === ownRequestId ? "mine" : "other";
}
