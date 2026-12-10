// The machines of a group: its members (STATIC) or its filter (DYNAMIC: ALL the
// tags, and one of the statuses). ONE definition, used by the groups route and
// the audit scheduler (LYNIS-UX-4).
import type { Prisma } from "@prisma/client";

export interface GroupLike {
  id: string;
  type: "STATIC" | "DYNAMIC";
  filter: unknown;
}

export function groupMachinesWhere(group: GroupLike): Prisma.MachineWhereInput {
  if (group.type === "STATIC") return { groupMembers: { some: { groupId: group.id } } };
  const filter = group.filter as { tags?: string[]; status?: string[] } | null;
  const where: Prisma.MachineWhereInput = {};
  if (filter?.tags && filter.tags.length > 0) {
    // Machines that have ALL specified tags
    where.AND = filter.tags.map((tagName: string) => ({ tags: { some: { tag: { name: tagName } } } }));
  }
  if (filter?.status && filter.status.length > 0) {
    where.status = { in: filter.status as Prisma.EnumMachineStatusFilter["in"] };
  }
  return where;
}
