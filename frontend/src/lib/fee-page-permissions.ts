/**
 * Per-page (per menu item) permission resources for the Fee Collection and
 * Finance Reports menus.
 *
 * A role can hold either an umbrella module grant (module + action, no
 * resource — covers every page of the module, matching all existing roles)
 * or a page-scoped grant (module + action + resource) that unlocks exactly
 * one menu page. The backend mirrors this: page endpoints require the page
 * resource, while umbrella grants satisfy every resource (AccessGuard).
 */
export interface PagePermission {
  /** Permission module the page belongs to. */
  module: string;
  /** Resource key scoped to this page (module + resource + action). */
  resource: string;
  label: string;
  description?: string;
  href: string;
}

/** Fee Collection menu pages that can be granted individually. */
export const FEE_COLLECTION_PAGES: PagePermission[] = [
  {
    module: 'fee-collection',
    resource: 'monthly-collection',
    label: 'Monthly Collection',
    href: '/fees/collection',
    description: 'Fee generation, the student-month ledger and payment collection',
  },
  {
    module: 'fee-collection',
    resource: 'payment-history',
    label: 'Payment History',
    href: '/fees/payments',
    description: 'Payment list, receipts and payment cancellation',
  },
  {
    module: 'fee-collection',
    resource: 'fee-adjustments',
    label: 'Fee Adjustments',
    href: '/fees/adjustments',
    description: 'Finance-review adjustments and migration reports',
  },
];

/**
 * The Fee Structure page is backed by the fee-management module (its read
 * endpoints are scoped to this resource). Fee Heads and Academic Years stay
 * module-level: their lists feed dropdowns and grids across many pages.
 */
export const FEE_MANAGEMENT_PAGES: PagePermission[] = [
  {
    module: 'fee-management',
    resource: 'fee-structure',
    label: 'Fee Structure',
    href: '/fees/structure',
    description: 'Class fee structure grids (fee-management module)',
  },
];

/** Finance Reports menu pages that can be granted individually. */
export const FINANCE_REPORT_PAGES: PagePermission[] = [
  {
    module: 'finance-reports',
    resource: 'collection-report',
    label: 'Collection Report',
    href: '/reports/collection',
  },
  {
    module: 'finance-reports',
    resource: 'dues-report',
    label: 'Due Report',
    href: '/reports/dues',
  },
  {
    module: 'finance-reports',
    resource: 'class-wise-report',
    label: 'Class/Section-wise Collection',
    href: '/reports/class-wise',
  },
  {
    module: 'finance-reports',
    resource: 'fee-head-report',
    label: 'Fee Head Report',
    href: '/reports/fee-heads',
  },
  {
    module: 'finance-reports',
    resource: 'revenue-report',
    label: 'Actual Target vs Actual Collected',
    href: '/reports/revenue',
  },
  {
    module: 'finance-reports',
    resource: 'planned-revenue-report',
    label: 'Planned Revenue Target',
    href: '/reports/planned-revenue',
  },
  {
    module: 'finance-reports',
    resource: 'student-ledger-report',
    label: 'Student Fee Ledger',
    href: '/reports/student-ledger',
  },
];

/** Page-scoped resources per module — used to aggregate module badge counts. */
export const PAGE_RESOURCES_BY_MODULE: Record<string, Set<string>> = [
  ...FEE_COLLECTION_PAGES,
  ...FEE_MANAGEMENT_PAGES,
  ...FINANCE_REPORT_PAGES,
].reduce<Record<string, Set<string>>>((acc, p) => {
  const set = acc[p.module] ?? new Set<string>();
  set.add(p.resource);
  acc[p.module] = set;
  return acc;
}, {});
