import { useState, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Server, Plus, Search, Zap, CheckSquare, Square } from "lucide-react";
import { useMachines } from "../hooks/useMachines";
import { useWebSocket } from "../hooks/useWebSocket";
import { useRole } from "../hooks/useRole";
import { checkEventCounts } from "../services/update-counts";
import MachineCard from "../components/MachineCard";
import BulkActionDialog from "../components/BulkActionDialog";
import { PageLoader } from "../components/ui";

export default function Machines() {
  const { t } = useTranslation(["machines", "common"]);
  // RO-BUTTONS — adding a machine and bulk actions are ADMIN (requireAdmin): no
  // selection, no "Add" for another role
  const { isAdmin } = useRole();
  const navigate = useNavigate();
  const { machines, loading, refresh, updateMachineStatus } = useMachines();
  // UPD-2b — a list check that ends updates that machine's count at once (no reload)
  useWebSocket({
    onMessage: (msg) => {
      const c = checkEventCounts(msg);
      if (c) updateMachineStatus(c.machineId, { updates: c.counts });
    },
  });
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showBulk, setShowBulk] = useState(false);

  const filtered = useMemo(() => {
    return machines.filter((m) => {
      const matchesSearch =
        m.name.toLowerCase().includes(search.toLowerCase()) ||
        m.hostname?.toLowerCase().includes(search.toLowerCase()) ||
        m.ipAddress?.includes(search);
      const matchesStatus =
        statusFilter === "all" || m.status === statusFilter;
      return matchesSearch && matchesStatus;
    });
  }, [machines, search, statusFilter]);

  const statusOptions = [
    { value: "all", label: t("filterAll") },
    { value: "ONLINE", label: t("common:status.online") },
    { value: "OFFLINE", label: t("common:status.offline") },
    { value: "ENROLLMENT_PENDING", label: t("common:status.pending") },
    { value: "REVOKED", label: t("common:status.revoked") },
  ];

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allVisibleSelected = filtered.length > 0 && filtered.every((m) => selected.has(m.id));
  const toggleAll = () => {
    if (allVisibleSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(filtered.map((m) => m.id)));
    }
  };

  const selectedMachines = machines.filter((m) => selected.has(m.id));

  if (loading) {
    return <PageLoader />;
  }

  return (
    <div className="p-6 max-w-7xl mx-auto">
      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t("common:nav.machines")}</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {t("registered", { count: machines.length })}
            {selected.size > 0 && t("selectedSuffix", { count: selected.size })}
          </p>
        </div>
        <div className="flex gap-2">
          {isAdmin && selected.size > 0 && (
            <button
              onClick={() => setShowBulk(true)}
              className="inline-flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors"
              style={{ background: "var(--nx-warning)", color: "var(--nx-bg-base)" }}
            >
              <Zap className="w-4 h-4" />
              {t("bulkAction", { count: selected.size })}
            </button>
          )}
          {isAdmin && <button
            onClick={() => navigate("/machines/new")}
            className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            <Plus className="w-4 h-4" />
            {t("common:actions.add")}
          </button>}
        </div>
      </div>

      {/* Filters + bulk select */}
      <div className="flex gap-3 mb-6 items-center">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("searchPlaceholder")}
            className="w-full rounded-lg border border-input bg-background pl-10 pr-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
        <div className="flex gap-1 rounded-lg border border-border p-1">
          {statusOptions.map((opt) => (
            <button
              key={opt.value}
              onClick={() => setStatusFilter(opt.value)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                statusFilter === opt.value
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        {isAdmin && filtered.length > 0 && (
          <button
            onClick={toggleAll}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
            title={allVisibleSelected ? t("toggleDeselectAll") : t("toggleSelectAll")}
          >
            {allVisibleSelected ? <CheckSquare className="w-3.5 h-3.5" /> : <Square className="w-3.5 h-3.5" />}
            {allVisibleSelected ? t("toggleNone") : t("toggleAll")}
          </button>
        )}
      </div>

      {/* Grid */}
      {filtered.length === 0 ? (
        <div className="text-center py-20 text-muted-foreground">
          <Server className="w-10 h-10 mx-auto mb-3 opacity-50" />
          <p>{t("empty")}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filtered.map((machine) => (
            <div key={machine.id} className="relative group h-full">
              {isAdmin && <button
                onClick={(e) => { e.stopPropagation(); toggle(machine.id); }}
                className={`absolute top-3 left-3 z-10 p-1 rounded transition-opacity hover:bg-background ${
                  selected.has(machine.id) ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                }`}
                title={selected.has(machine.id) ? t("common:actions.deselect") : t("common:actions.select")}
                style={{
                  background: selected.has(machine.id) ? "var(--nx-primary)" : "var(--nx-bg-surface)",
                  border: "1px solid var(--nx-border)",
                }}
              >
                {selected.has(machine.id) ? (
                  <CheckSquare className="w-3.5 h-3.5" style={{ color: "var(--nx-bg-base)" }} />
                ) : (
                  <Square className="w-3.5 h-3.5" style={{ color: "var(--nx-text-weak)" }} />
                )}
              </button>}
              <MachineCard machine={machine} onDeleted={refresh} />
            </div>
          ))}
        </div>
      )}

      {showBulk && selectedMachines.length > 0 && (
        <BulkActionDialog
          machines={selectedMachines}
          onClose={() => setShowBulk(false)}
          onCompleted={() => { refresh(); setSelected(new Set()); }}
        />
      )}
    </div>
  );
}
