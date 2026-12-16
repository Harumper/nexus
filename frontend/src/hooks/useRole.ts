import { useAuth } from "./useAuth";
import { hasAdminRights, hasOperatorRights } from "../services/roles";

/** RO-BUTTONS — the signed-in user's rights, from the ONE definition (services/roles.ts). */
export function useRole(): { canOperate: boolean; isAdmin: boolean } {
  const { user } = useAuth();
  return { canOperate: hasOperatorRights(user?.role), isAdmin: hasAdminRights(user?.role) };
}
