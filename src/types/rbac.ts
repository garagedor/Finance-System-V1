// Role-Based Access Control (RBAC) types + permission catalog.
//
// The PERMISSION_CATALOG is the source of truth for every permission the
// codebase recognises. New permissions are added here first; the roles UI
// renders straight from this catalog so any new entry shows up automatically
// in the permission matrix.

export type PermissionAction =
  | "view"
  | "create"
  | "edit"
  | "delete"
  | "approve"
  | "dispute"
  | "export"
  | "manage"
  | "run"
  | "live"
  | "connect"
  | "disconnect"
  | "sync"
  | "reconcile"
  | "deliver"
  | "post_ledger"
  | "reset_password"
  // Warehouse verbs. These exist because the Warehouse application enforces
  // them; the catalog mirrors its strings rather than translating them.
  | "submit"
  | "confirm"
  | "cancel"
  | "close"
  | "count"
  | "post"
  | "adjust"
  | "move"
  | "admin"
  // Job verification (2026-12-25).
  | "verify_daily"
  | "verify_bulk"
  | "history";

/** A permission identifier of the form `module:section:action`. */
export type Permission = string;

export interface PermissionDef {
  /** Stable key — never change once shipped (would break stored role data). */
  key: Permission;
  /** Top-level grouping shown as a section header in the matrix UI. */
  module: "system" | "crm" | "finance" | "wh" | "arena";
  /** Sub-grouping inside a module. Same `section` rows are clustered. */
  section: string;
  /** The action verb. */
  action: PermissionAction;
  /** Short human-readable label for the matrix UI. */
  label: string;
  /** Optional one-line tooltip explanation. */
  description?: string;
}

/** Convenience builder so the catalog list stays readable. */
function p(
  module: PermissionDef["module"],
  section: string,
  action: PermissionAction,
  label: string,
  description?: string
): PermissionDef {
  return { key: `${module}:${section}:${action}`, module, section, action, label, description };
}

/**
 * Warehouse permissions.
 *
 * The key is written out rather than assembled, because Warehouse is a separate
 * application that enforces these exact strings in its own verifier. Authority
 * and verifier must agree character for character — a builder deriving
 * `wh:admin` as `wh:admin:manage` would silently produce a claim Warehouse
 * ignores. There is deliberately no translation table.
 *
 * Source of truth: lbs-warehouse/src/lib/auth/claims.ts WAREHOUSE_PERMISSIONS.
 */
function wh(
  key: Permission,
  section: string,
  action: PermissionAction,
  label: string,
  description?: string
): PermissionDef {
  return { key, module: "wh", section, action, label, description };
}

/** Every permission the application recognises. Order = display order. */
export const PERMISSION_CATALOG: ReadonlyArray<PermissionDef> = [
  // ── System ────────────────────────────────────────────────────────────
  p("system", "users", "view", "View users"),
  p("system", "users", "create", "Create users"),
  p("system", "users", "edit", "Edit users"),
  p("system", "users", "delete", "Delete users"),
  p("system", "users", "reset_password", "Reset passwords"),
  p("system", "roles", "view", "View roles"),
  p("system", "roles", "create", "Create roles"),
  p("system", "roles", "edit", "Edit roles & permissions"),
  p("system", "roles", "delete", "Delete custom roles"),
  p("system", "integrations", "view", "View integrations (Plaid, etc.)"),
  p("system", "integrations", "edit", "Configure integrations"),
  p("system", "ai", "view", "View AI Workspace"),
  p("system", "ai", "manage", "Run AI actions & automations"),
  p("system", "ai", "live", "Use the live voice assistant"),

  // ── CRM (legacy main app) ─────────────────────────────────────────────
  p("crm", "home", "view", "CRM home dashboard"),
  p("crm", "jobs", "view", "View jobs"),
  p("crm", "jobs", "create", "Create jobs"),
  p("crm", "jobs", "edit", "Edit jobs"),
  p("crm", "jobs", "delete", "Delete jobs"),
  p("crm", "jobs", "approve", "Approve jobs"),
  // Job verification + change tracking (owner spec 2026-12-25). The weekly
  // verification is the existing V and stays under crm:jobs:approve.
  p("crm", "jobs", "verify_daily", "Daily-verify jobs", "Mark a job's current revision as checked by the daily reviewer"),
  p("crm", "jobs", "verify_bulk", "Bulk weekly-verify unchanged jobs", "Weekly-verify every job that was daily-verified and has not changed since"),
  p("crm", "jobs", "history", "View job change history", "See who changed which job fields, when and why"),
  p("crm", "jobs", "dispute", "Open job disputes"),
  p("crm", "customers", "view", "View customers"),
  p("crm", "customers", "edit", "Edit customers"),
  p("crm", "locations", "view", "View locations / areas"),
  p("crm", "locations", "edit", "Edit locations / areas"),
  p("crm", "technicians", "view", "View technicians (CRM)"),
  p("crm", "technicians", "edit", "Edit technicians (CRM)"),
  p("crm", "stats", "view", "View statistics page"),
  p("crm", "balance_report", "view", "View balance report"),
  p("crm", "balance_report", "export", "Export balance report"),
  p("crm", "payment_method_report", "view", "View payment-method report"),
  p("crm", "verify_reports", "view", "View weekly verify-reports"),
  p("crm", "verify_reports", "edit", "Edit weekly verify-reports / mappings"),
  p("crm", "tech_self", "view", "Technician self-view"),

  // ── Finance Portal ────────────────────────────────────────────────────
  p("finance", "dashboard", "view", "Executive dashboard"),

  p("finance", "income", "view", "View income"),
  p("finance", "income", "create", "Create income"),
  p("finance", "income", "edit", "Edit income"),
  p("finance", "income", "delete", "Delete income"),

  p("finance", "recurring_income", "view", "View recurring income"),
  p("finance", "recurring_income", "create", "Create recurring income"),
  p("finance", "recurring_income", "edit", "Edit recurring income"),
  p("finance", "recurring_income", "delete", "Delete recurring income"),
  p("finance", "recurring_income", "run", "Run recurring income generator"),

  p("finance", "expenses", "view", "View expenses"),
  p("finance", "expenses", "create", "Create expenses"),
  p("finance", "expenses", "edit", "Edit expenses"),
  p("finance", "expenses", "delete", "Delete expenses"),

  p("finance", "recurring_expenses", "view", "View recurring expenses"),
  p("finance", "recurring_expenses", "create", "Create recurring expenses"),
  p("finance", "recurring_expenses", "edit", "Edit recurring expenses"),
  p("finance", "recurring_expenses", "delete", "Delete recurring expenses"),
  p("finance", "recurring_expenses", "run", "Run recurring expense generator"),

  p("finance", "payouts", "view", "View payouts"),
  p("finance", "payouts", "create", "Create payouts"),
  p("finance", "payouts", "edit", "Edit payouts"),
  p("finance", "payouts", "delete", "Delete payouts"),

  p("finance", "reports", "view", "View saved reports"),
  p("finance", "reports", "create", "Generate reports"),
  p("finance", "reports", "edit", "Edit reports"),
  p("finance", "reports", "delete", "Delete reports"),

  p("finance", "providers", "view", "View providers"),
  p("finance", "providers", "edit", "Edit providers"),
  p("finance", "area_managers", "view", "View area managers"),
  p("finance", "area_managers", "create", "Create area managers"),
  p("finance", "area_managers", "edit", "Edit area managers"),
  p("finance", "area_managers", "delete", "Delete area managers"),
  p("finance", "technicians", "view", "View technicians (finance)"),
  p("finance", "technicians", "edit", "Edit technicians (finance)"),
  p("finance", "employees", "view", "View employees & positions"),
  p("finance", "employees", "edit", "Edit employees & positions"),

  p("finance", "debts", "view", "View debts & balances"),
  p("finance", "debts", "edit", "Edit debts"),

  p("finance", "disputes", "view", "View disputes & refunds"),
  p("finance", "disputes", "edit", "Edit disputes & refunds"),

  p("finance", "equipment", "view", "View equipment finance"),
  p("finance", "equipment", "edit", "Edit equipment finance"),

  // Equipment ordering — product catalog
  p("finance", "equipment_products", "view", "View product catalog"),
  p("finance", "equipment_products", "create", "Create products"),
  p("finance", "equipment_products", "edit", "Edit products"),
  // Company cost is confidential — gated separately from the rest of a product.
  p("finance", "equipment_cost", "view", "View company cost", "See internal company cost on products/orders"),
  p("finance", "equipment_cost", "edit", "Edit company cost"),
  p("finance", "equipment_price", "view", "View area-manager price"),
  // Equipment ordering — orders
  p("finance", "equipment_orders", "view", "View equipment orders"),
  p("finance", "equipment_orders", "create", "Create equipment orders"),
  p("finance", "equipment_orders", "approve", "Approve equipment orders"),
  p("finance", "equipment_orders", "deliver", "Mark orders delivered / ready"),
  p("finance", "equipment_orders", "post_ledger", "Post orders to the ledger", "Charge the AM selling total to the Area Manager's ledger"),
  // Equipment ordering — returns / credits (Phase B)
  p("finance", "equipment_returns", "create", "Create equipment returns"),
  p("finance", "equipment_returns", "approve", "Approve equipment credits"),
  // Reporting
  p("finance", "equipment_profitability", "view", "View equipment profitability"),

  p("finance", "documents", "view", "View reports & documents"),
  p("finance", "documents", "create", "Create documents"),
  p("finance", "documents", "edit", "Edit documents"),
  p("finance", "documents", "delete", "Delete documents"),

  p("finance", "banking", "view", "View bank connections & transactions"),
  p("finance", "banking", "connect", "Connect new banks"),
  p("finance", "banking", "disconnect", "Disconnect banks"),
  p("finance", "banking", "sync", "Sync bank transactions"),
  p("finance", "banking", "reconcile", "Match bank txns to CRM"),

  p("finance", "settings", "view", "View finance settings"),
  p("finance", "settings", "edit", "Edit finance settings"),

  p("finance", "tasks", "view", "View the team task board"),
  p("finance", "tasks", "create", "Create tasks"),
  p("finance", "tasks", "edit", "Edit / move tasks"),
  p("finance", "tasks", "delete", "Delete tasks"),

  // ── 317 Live Arena ────────────────────────────────────────────────────
  // Admin Control Center only. No seeded role is given these; grant them
  // additively (extra_permissions). Activating, amending, suspending, budget
  // ceiling, approver list and owner confirmations are tied to the owner's
  // account in the Arena settings, never to a permission an admin can hold.
  p("arena", "console", "view", "View the Arena Control Center", "Competitions, rules, previews, review queue and audit, read-only."),
  p("arena", "rules", "edit", "Edit Arena drafts and templates", "Create competitions, edit draft rules, save templates, schedule weeks."),
  p("arena", "review", "edit", "Work the Arena review queue", "Scan CRM weeks and decide review cases. Some decisions still need the owner."),

  // ── Warehouse ─────────────────────────────────────────────────────────
  // Mirrors lbs-warehouse exactly. Holding one of these is what makes a user
  // entitled to the warehouse module; none grants anything in CRM or Finance,
  // and no seeded role is given any of them.
  wh("wh:catalog:view",     "catalog",   "view",    "View products"),
  wh("wh:catalog:edit",     "catalog",   "edit",    "Edit products"),
  wh("wh:topology:view",    "topology",  "view",    "View warehouses & locations"),
  wh("wh:topology:edit",    "topology",  "edit",    "Edit warehouses & locations"),

  wh("wh:po:view",          "po",        "view",    "View purchase orders"),
  wh("wh:po:create",        "po",        "create",  "Create purchase orders"),
  wh("wh:po:edit",          "po",        "edit",    "Edit purchase order lines"),
  wh("wh:po:submit",        "po",        "submit",  "Submit to the supplier"),
  wh("wh:po:confirm",       "po",        "confirm", "Record supplier confirmation"),
  wh("wh:po:cancel",        "po",        "cancel",  "Cancel an order", "Unavailable once inbound."),
  wh("wh:po:close",         "po",        "close",   "Close an order", "Commercial completion after claims and costs settle."),

  wh("wh:shipment:view",    "shipment",  "view",    "View shipments & containers"),
  wh("wh:shipment:edit",    "shipment",  "edit",    "Edit shipments & allocations"),

  wh("wh:receiving:view",   "receiving", "view",    "View receiving sessions"),
  wh("wh:receiving:count",  "receiving", "count",   "Count an inbound shipment", "Counting alone never changes inventory."),
  wh("wh:receiving:post",   "receiving", "post",    "Post counts to inventory", "The moment counts become stock."),

  wh("wh:inventory:view",   "inventory", "view",    "View stock & movements"),
  wh("wh:inventory:adjust", "inventory", "adjust",  "Adjust stock & change condition", "Appends a correcting movement; never edits history."),
  wh("wh:putaway:move",     "putaway",   "move",    "Move stock out of receiving"),

  // Warehouse Finance is the landed-cost side of the warehouse: what an order
  // cost once freight, duty and handling are allocated across its lines. It is
  // a different thing from the Finance Portal above, which is the company's
  // books — a holder of one is not thereby a holder of the other.
  //
  // Internal by construction. Warehouse's own `requireFinance` refuses any
  // identity whose account type is not `employee`, before it looks at the
  // permission at all, so a supplier agent handed one of these by a
  // misconfigured role still cannot read a cost.
  wh("wh:finance:view",     "finance",   "view",    "Warehouse Finance — View",
     "Landed costs, expenses and profitability inside Warehouse. Not the Finance Portal."),
  wh("wh:finance:edit",     "finance",   "edit",    "Warehouse Finance — Edit",
     "Record and allocate warehouse costs. Does not imply View; grant both."),

  wh("wh:admin",            "admin",     "admin",   "Warehouse administrator", "Implies every other warehouse permission, inside Warehouse only."),
] as const;

/** Map from key → definition, for O(1) lookup. */
export const PERMISSION_BY_KEY: Readonly<Record<Permission, PermissionDef>> =
  Object.fromEntries(PERMISSION_CATALOG.map((p) => [p.key, p]));

/** All recognised permission keys. */
export const ALL_PERMISSIONS: ReadonlyArray<Permission> = PERMISSION_CATALOG.map((p) => p.key);

/** Pretty label for a module (used as section header in the matrix). */
export const MODULE_LABEL: Record<PermissionDef["module"], string> = {
  system: "System",
  crm: "CRM",
  finance: "Finance Portal",
  wh: "Warehouse",
  arena: "317 Live Arena",
};

/**
 * Holding any of these entitles a user to the warehouse module.
 *
 * Derived from the catalog rather than listed again, so a permission added
 * above cannot be forgotten here.
 */
export const WAREHOUSE_PERMISSIONS: ReadonlyArray<Permission> = PERMISSION_CATALOG
  .filter((d) => d.module === "wh")
  .map((d) => d.key);

/**
 * Canonical membership, not prefix recognition.
 *
 * This decides what enters a Warehouse token's `warehouse_permissions` claim,
 * so a string that merely looks like one — `wh:dashboard:view`, say, which does
 * not exist — must not qualify. Two catalog filters elsewhere already stop an
 * unknown key becoming effective; this closes the gap at the point where the
 * claim is built rather than relying on them.
 */
const WAREHOUSE_PERMISSION_SET: ReadonlySet<string> = new Set(WAREHOUSE_PERMISSIONS);

export function isWarehousePermission(key: string): boolean {
  return WAREHOUSE_PERMISSION_SET.has(key);
}

// ── Records stored in MongoDB ───────────────────────────────────────────────

export interface RoleRecord {
  _id: string; // newId("role")
  /** Display name. Editable for system roles too, but key stays stable. */
  name: string;
  /** Stable identifier for system roles (e.g. "admin"). Never changes. */
  key?: string;
  description?: string;
  permissions: Permission[];
  /** System roles are seeded by the app; users can edit perms but not delete. */
  is_system: boolean;
  created_at: string;
  created_by?: string;
  updated_at: string;
  updated_by?: string;
}

/** Kinds of things the audit log can track. */
export type AuditKind =
  | "role"
  | "user"
  | "expense"
  | "income"
  | "payout"
  | "refund"
  | "debt"
  | "dispute"
  | "settlement"
  | "recurring_expense"
  | "recurring_income"
  | "bank_txn"
  | "recon_match"
  | "report"
  | "task"
  | "equipment"
  | "auth";

/** Audit row written on every mutation that touches money or access. */
export interface AuditRecord {
  _id: string;
  target_kind: AuditKind;
  /** _id of the affected document (string form). */
  target_id: string;
  /** Snapshot of the relevant fields before (null on create). */
  before: unknown;
  /** Snapshot of the relevant fields after (null on delete). */
  after: unknown;
  /** One-line human summary, e.g. "Created expense Office Rent $1,200". */
  summary: string;
  /** Optional category for filtering — usually mirrors `target_kind` but
   *  e.g. an auth event might have action="login_failed". */
  action?: string;
  /** Username of the actor. */
  changed_by: string;
  changed_at: string;
}

/** @deprecated alias kept so the RBAC code reads naturally. */
export type RoleAuditRecord = AuditRecord;

/** Stable keys of seeded system roles. Used to find them on startup. */
export const SYSTEM_ROLE_KEYS = {
  admin: "admin",
  office: "office",
  bookkeeper: "bookkeeper",
  locationManager: "location-manager",
  simple: "simple",
} as const;

export type SystemRoleKey = (typeof SYSTEM_ROLE_KEYS)[keyof typeof SYSTEM_ROLE_KEYS];
