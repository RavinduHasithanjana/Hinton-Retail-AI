/**
 * Zod request schemas shared by backend (middleware validation)
 * and desktop (React Hook Form). Types are inferred — do not hand-duplicate.
 */
import { z } from 'zod';

export const uuidSchema = z.uuid();
export const emailSchema = z.email().max(255).transform((v) => v.toLowerCase().trim());

/** Route params like /users/:id */
export const idParamSchema = z.object({ id: uuidSchema });

/** Money arrives as a string with at most 2 decimals ("1234.56"); never a float. */
export const moneySchema = z
  .string()
  .regex(/^\d{1,13}(\.\d{1,2})?$/, 'Invalid monetary amount');

/** Quantities support up to 4 decimals for hardware units (0.5 cube, 12.25 feet). */
export const quantitySchema = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,4})?$/, 'Invalid quantity');

const passwordPolicy = z
  .string()
  .min(10, 'Use at least 10 characters')
  .max(128)
  .regex(/[a-zA-Z]/, 'Include at least one letter')
  .regex(/\d/, 'Include at least one number');

/** ---------------- Auth ---------------- */

export const registerSchema = z.object({
  organizationName: z.string().min(3).max(160),
  slug: z
    .string()
    .min(3)
    .max(48)
    .regex(/^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])?$/, 'Lowercase letters, numbers, hyphens'),
  fullName: z.string().min(3).max(120),
  email: emailSchema,
  password: passwordPolicy,
  phone: z.string().min(7).max(20).optional(),
  branchName: z.string().min(2).max(120).default('Main Branch'),
  branchCode: z.string().min(1).max(12).default('MAIN'),
  defaultCurrency: z.string().length(3).default('LKR'),
  defaultTimezone: z.string().default('Asia/Colombo'),
});
export type RegisterRequest = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  organizationSlug: z.string().min(1).max(48),
  email: emailSchema,
  password: z.string().min(1).max(128),
});
export type LoginRequest = z.infer<typeof loginSchema>;

export const pinLoginSchema = z.object({
  deviceKey: z.string().min(8).max(128),
  pin: z.string().regex(/^\d{4,6}$/, '4–6 digits'),
});
export type PinLoginRequest = z.infer<typeof pinLoginSchema>;

export const refreshSchema = z.object({
  refreshToken: z.string().min(20).max(200),
});

export const forgotPasswordSchema = z.object({
  organizationSlug: z.string().min(1).max(48),
  email: emailSchema,
});

export const resetPasswordSchema = z.object({
  token: z.string().min(20).max(200),
  newPassword: passwordPolicy,
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordPolicy,
});

/** ---------------- Organizations ---------------- */

export const updateOrganizationSchema = z
  .object({
    name: z.string().min(3).max(160).optional(),
    legalName: z.string().max(160).nullish(),
    registrationNo: z.string().max(60).nullish(),
    taxNumber: z.string().max(60).nullish(),
    phone: z.string().max(20).nullish(),
    email: emailSchema.nullish(),
    address: z.string().max(400).nullish(),
    logoUrl: z.string().max(500).nullish(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const upsertSettingSchema = z.object({
  key: z
    .string()
    .min(2)
    .max(60)
    .regex(/^[a-z0-9_.]+$/),
  value: z.unknown(),
});

/** ---------------- Branches & warehouses ---------------- */

export const createBranchSchema = z.object({
  code: z
    .string()
    .min(1)
    .max(12)
    .regex(/^[A-Z0-9-]+$/, 'Uppercase letters, numbers, hyphens'),
  name: z.string().min(2).max(120),
  phone: z.string().min(7).max(20).optional(),
  address: z.string().max(400).optional(),
});
export const updateBranchSchema = createBranchSchema
  .partial()
  .omit({ code: true })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const createWarehouseSchema = z.object({
  code: z.string().min(1).max(12).regex(/^[A-Z0-9-]+$/),
  name: z.string().min(2).max(120),
});
export type CreateBranchRequest = z.infer<typeof createBranchSchema>;

/** ---------------- Users & roles ---------------- */

export const createUserSchema = z.object({
  email: emailSchema,
  fullName: z.string().min(3).max(120),
  phone: z.string().min(7).max(20).optional(),
  password: passwordPolicy.optional(),
  pin: z.string().regex(/^\d{4,6}$/).optional(),
  mustChangePassword: z.boolean().default(false),
  roles: z
    .array(
      z.object({
        roleId: uuidSchema,
        branchId: uuidSchema.nullish(),
      }),
    )
    .max(8)
    .default([]),
});
export type CreateUserRequest = z.infer<typeof createUserSchema>;

export const updateUserSchema = z
  .object({
    fullName: z.string().min(3).max(120).optional(),
    phone: z.string().min(7).max(20).nullish(),
    isActive: z.boolean().optional(),
    mustChangePassword: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const grantRoleSchema = z.object({
  roleId: uuidSchema,
  branchId: uuidSchema.nullish(),
});

export const setPasswordSchema = z.object({
  newPassword: passwordPolicy,
});

export const setPinSchema = z
  .object({
    pin: z.string().regex(/^\d{4,6}$/, '4–6 digits'),
  })
  .refine((v) => !/^(\d)\1+$/.test(v.pin), 'PIN must not be all the same digit');

export const createRoleSchema = z.object({
  key: z
    .string()
    .min(2)
    .max(40)
    .regex(/^[a-z0-9_]+$/, 'Lowercase letters, numbers, underscores'),
  name: z.string().min(2).max(80),
  description: z.string().max(300).optional(),
  permissions: z.array(z.string()).min(1),
});

export const updateRolePermissionsSchema = z.object({
  permissions: z.array(z.string()).min(0),
});

/** ---------------- Lists ---------------- */

export const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  sortBy: z.string().max(40).optional(),
  search: z.string().max(80).optional(),
});
export type ListQueryRequest = z.infer<typeof listQuerySchema>;

export const auditLogQuerySchema = listQuerySchema.extend({
  action: z.string().max(60).optional(),
  userId: uuidSchema.optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
});

/** ---------------- Devices ---------------- */

export const registerDeviceSchema = z.object({
  name: z.string().min(2).max(80),
  deviceKind: z.enum(['pos_terminal', 'desktop']),
  deviceKey: z
    .string()
    .min(8)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
  branchId: uuidSchema.nullish(),
  appVersion: z.string().max(20).optional(),
});
export type RegisterDeviceRequest = z.infer<typeof registerDeviceSchema>;

/** ---------------- Products (Phase 2) ---------------- */

export const createProductSchema = z.object({
  sku: z.string().min(2).max(40).regex(/^[A-Za-z0-9-]+$/),
  barcode: z.string().regex(/^\d{6,14}$/).nullish(),
  name: z.string().min(3).max(160),
  description: z.string().max(1000).optional(),
  categoryId: uuidSchema.nullish(),
  brandId: uuidSchema.nullish(),
  unitId: uuidSchema,
  purchasePrice: moneySchema,
  landedCost: moneySchema,
  retailPrice: moneySchema,
  wholesalePrice: moneySchema,
  contractorPrice: moneySchema,
  minSellPrice: moneySchema,
  taxRate: z.coerce.number().min(0).max(100).default(0),
  minStockLevel: quantitySchema.default('0'),
  reorderQty: quantitySchema.default('0'),
  warrantyMonths: z.coerce.number().int().min(0).max(120).nullish(),
});
export type CreateProductRequest = z.infer<typeof createProductSchema>;

export const updateProductSchema = z
  .object({
    name: z.string().min(3).max(160).optional(),
    description: z.string().max(1000).nullish(),
    categoryId: uuidSchema.nullish(),
    brandId: uuidSchema.nullish(),
    barcode: z.string().regex(/^\d{6,14}$/).nullish(),
    purchasePrice: moneySchema.optional(),
    landedCost: moneySchema.optional(),
    retailPrice: moneySchema.optional(),
    wholesalePrice: moneySchema.optional(),
    contractorPrice: moneySchema.optional(),
    minSellPrice: moneySchema.optional(),
    taxRate: z.coerce.number().min(0).max(100).optional(),
    minStockLevel: quantitySchema.optional(),
    reorderQty: quantitySchema.optional(),
    warrantyMonths: z.coerce.number().int().min(0).max(120).nullish(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const productQuerySchema = listQuerySchema.extend({
  categoryId: uuidSchema.optional(),
  activeOnly: z.coerce.boolean().default(true),
  // The POS terminal caches the full catalog client-side; 500 is the sane
  // upper bound for a hardware store catalog in one request.
  pageSize: z.coerce.number().int().min(1).max(500).default(25),
});

export const productLookupQuerySchema = z.object({
  code: z.string().min(1).max(40),
  branchId: uuidSchema.optional(),
});

/** ---------------- Inventory (Phase 2) ---------------- */

export const inventoryBalanceQuerySchema = listQuerySchema.extend({
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  productId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  warehouseId: uuidSchema.optional(),
  lowStock: z.coerce.boolean().default(false),
});

export const stockMovementQuerySchema = listQuerySchema.extend({
  productId: uuidSchema.optional(),
  warehouseId: uuidSchema.optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
});

export const stockAdjustmentSchema = z.object({
  expectedQty: z.string().regex(/^-?\d{1,11}(\.\d{1,4})?$/).optional(),
  productId: uuidSchema,
  warehouseId: uuidSchema,
  newQty: quantitySchema.refine((v) => Number(v) >= 0, 'Quantity cannot be negative'),
  reason: z.string().min(3).max(300),
});

/** ---------------- Customers (Phase 2) ---------------- */

/** Customers list (POS caches the full list client-side). */
export const customerQuerySchema = listQuerySchema.extend({
  pageSize: z.coerce.number().int().min(1).max(500).default(25),
});

export const createCustomerSchema = z.object({
  name: z.string().min(3).max(160),
  customerType: z
    .enum(['retail', 'contractor', 'plumber', 'electrician', 'painter', 'company'])
    .default('retail'),
  phone: z.string().min(7).max(20).optional(),
  email: emailSchema.nullish(),
  address: z.string().max(400).optional(),
  priceKind: z.enum(['retail', 'wholesale', 'contractor']).default('retail'),
  creditLimit: moneySchema.default('0'),
  creditDays: z.coerce.number().int().min(0).max(180).default(0),
  notes: z.string().max(500).optional(),
});
export type CreateCustomerRequest = z.infer<typeof createCustomerSchema>;

export const updateCustomerSchema = createCustomerSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

/** ---------------- Sales / POS (Phase 2) ---------------- */

export const saleItemInputSchema = z.object({
  productId: uuidSchema,
  qty: z.coerce.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'Invalid quantity'),
  discountPct: z.coerce.number().min(0).max(100).default(0),
});

export const paymentInputSchema = z.object({
  method: z.enum(['cash', 'card', 'bank_transfer', 'cheque', 'credit']),
  amount: moneySchema,
  reference: z.string().max(120).optional(),
});

export const createSaleSchema = z.object({
  branchId: uuidSchema,
  customerId: uuidSchema.nullish(),
  items: z.array(saleItemInputSchema).min(1).max(200),
  invoiceDiscount: moneySchema.default('0'),
  deliveryCharge: moneySchema.default('0'),
  payments: z.array(paymentInputSchema).min(1).max(10),
  /** Manager PIN — required when a line falls below the margin floor and
   *  the cashier themselves lacks sales.discount.approve. */
  managerPin: z.string().regex(/^\d{4,6}$/).optional(),
});
export type CreateSaleRequest = z.infer<typeof createSaleSchema>;

export const saleQuerySchema = listQuerySchema.extend({
  billType: z.enum(['all', 'credit', 'unpaid']).default('all'),
  status: z.enum(['completed', 'voided']).optional(),
  customerId: uuidSchema.optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
});

export const voidSaleSchema = z.object({
  reason: z.string().min(3).max(300),
});

export const saleReturnSchema = z.object({
  items: z
    .array(
      z.object({
        productId: uuidSchema,
        qty: z.coerce.string().regex(/^\d{1,10}(\.\d{1,4})?$/),
      }),
    )
    .min(1)
    .max(100),
  reason: z.string().min(3).max(300),
  restock: z.boolean().default(true),
  refundMethod: z.enum(['cash', 'card', 'bank_transfer', 'credit_note']).default('cash'),
});

/** ---------------- Suppliers & purchasing (Phase 2) ---------------- */

export const createSupplierSchema = z.object({
  name: z.string().min(3).max(160),
  phone: z.string().min(7).max(20).optional(),
  email: emailSchema.nullish(),
  address: z.string().max(400).optional(),
  paymentTerms: z.string().max(200).optional(),
  creditDays: z.coerce.number().int().min(0).max(180).default(0),
  creditLimit: moneySchema.default('0'),
  notes: z.string().max(500).optional(),
});
export type CreateSupplierRequest = z.infer<typeof createSupplierSchema>;

export const updateSupplierSchema = createSupplierSchema
  .partial()
  .extend({ isActive: z.boolean().optional() })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const supplierQuerySchema = listQuerySchema.extend({
  pageSize: z.coerce.number().int().min(1).max(500).default(25),
});

export const poItemInputSchema = z.object({
  productId: uuidSchema,
  qty: z.coerce.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'Invalid quantity'),
  unitCost: z.coerce.string().regex(/^\d{1,11}(\.\d{1,4})?$/, 'Invalid cost'),
});

export const createPurchaseOrderSchema = z.object({
  branchId: uuidSchema,
  supplierId: uuidSchema,
  expectedDate: z.string().date().optional(),
  items: z.array(poItemInputSchema).min(1).max(200),
  taxTotal: moneySchema.default('0'),
  notes: z.string().max(500).optional(),
});

export const poQuerySchema = listQuerySchema.extend({
  status: z
    .enum(['pending_approval', 'approved', 'partially_received', 'received', 'closed', 'cancelled'])
    .optional(),
  supplierId: uuidSchema.optional(),
});

export const grnItemInputSchema = z.object({
  productId: uuidSchema,
  qty: z.coerce.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'Invalid quantity'),
  unitCost: z.coerce.string().regex(/^\d{1,11}(\.\d{1,4})?$/, 'Invalid cost'),
});

export const createGrnSchema = z.object({
  supplierReference: z.string().trim().min(1).max(80).regex(/^[^\r\n]+$/).optional(),
  branchId: uuidSchema,
  supplierId: uuidSchema,
  poId: uuidSchema.optional(),
  items: z.array(grnItemInputSchema).min(1).max(200),
  landedCostTotal: moneySchema.default('0'),
  landedCostMethod: z.enum(['by_value', 'by_qty']).default('by_value'),
  notes: z.string().max(500).optional(),
});
export type CreateGrnRequest = z.infer<typeof createGrnSchema>;

export const grnQuerySchema = listQuerySchema.extend({
  branchId: uuidSchema.optional(),
  supplierId: uuidSchema.optional(),
  poId: uuidSchema.optional(),
});

export const createPurchaseInvoiceSchema = z
  .object({
    branchId: uuidSchema,
    supplierId: uuidSchema,
    /** When linked to a GRN, item lines and subtotal come from the GRN. */
    grnId: uuidSchema.optional(),
    supplierInvoiceNo: z.string().min(1).max(40),
    invoiceDate: z.string().date().optional(),
    /** Credit period in days — defaults to the supplier's terms. */
    creditDays: z.coerce.number().int().min(0).max(180).optional(),
    discountTotal: moneySchema.default('0'),
    taxTotal: moneySchema.default('0'),
    /** Standalone bills (no GRN) carry their own item lines. */
    items: z.array(poItemInputSchema).max(200).optional(),
    notes: z.string().max(500).optional(),
  })
  .refine((v) => v.grnId !== undefined || (v.items !== undefined && v.items.length > 0), {
    message: 'Provide either a GRN or item lines',
    path: ['items'],
  });
export type CreatePurchaseInvoiceRequest = z.infer<typeof createPurchaseInvoiceSchema>;

export const purchaseInvoiceQuerySchema = listQuerySchema.extend({
  status: z.enum(['unpaid', 'partial', 'paid', 'void', 'overdue']).optional(),
  supplierId: uuidSchema.optional(),
});

export const createSupplierPaymentSchema = z.object({
  supplierId: uuidSchema,
  branchId: uuidSchema,
  method: z.enum(['cash', 'card', 'bank_transfer', 'cheque']),
  bankAccountId: uuidSchema.optional(),
  amount: moneySchema,
  reference: z.string().max(120).optional(),
  /** Optional cheque details when paying by cheque (auto-registers PDC). */
  cheque: z
    .object({
      chequeBankName: z.string().min(2).max(120),
      chequeNo: z.string().min(2).max(40),
      chequeDate: z.string().date().optional(),
      dueDate: z.string().date(),
    })
    .optional(),
  /** Explicit allocation; when omitted the payment auto-allocates FIFO. */
  allocations: z
    .array(z.object({ invoiceId: uuidSchema, amount: moneySchema }))
    .max(50)
    .optional(),
});

export const supplierPaymentQuerySchema = listQuerySchema.extend({
  supplierId: uuidSchema.optional(),
});

/** ---------------- Customer Credit Collections (Phase 3) ---------------- */

export const createCustomerPaymentSchema = z.object({
  customerId: uuidSchema,
  branchId: uuidSchema,
  method: z.enum(['cash', 'card', 'bank_transfer', 'cheque']),
  bankAccountId: uuidSchema.optional(),
  amount: moneySchema.refine((v) => Number(v) > 0, 'Amount must be greater than zero'),
  reference: z.string().max(120).optional(),
  cheque: z
    .object({
      chequeBankName: z.string().min(2).max(120),
      chequeNo: z.string().min(2).max(40),
      chequeDate: z.string().date().optional(),
      dueDate: z.string().date(),
    })
    .optional(),
  allocations: z
    .array(z.object({ invoiceId: uuidSchema, amount: moneySchema }))
    .max(50)
    .optional(),
});
export type CreateCustomerPaymentRequest = z.infer<typeof createCustomerPaymentSchema>;

export const customerPaymentQuerySchema = listQuerySchema.extend({
  customerId: uuidSchema.optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
});

/** ---------------- Accounting: CoA, Journals, Periods (Phase 3) ---------------- */

export const accountTypeSchema = z.enum(['asset', 'liability', 'equity', 'income', 'expense']);

export const createAccountSchema = z.object({
  code: z
    .string()
    .min(2)
    .max(20)
    .regex(/^[A-Z0-9.-]+$/, 'Uppercase letters, numbers, dots or hyphens'),
  name: z.string().min(2).max(140),
  type: accountTypeSchema,
  subtype: z.string().max(40).optional(),
  parentId: uuidSchema.nullish(),
  openingBalance: z
    .string()
    .regex(/^-?\d{1,13}(\.\d{1,2})?$/, 'Invalid monetary amount')
    .default('0.00'),
});
export type CreateAccountRequest = z.infer<typeof createAccountSchema>;

export const updateAccountSchema = z
  .object({
    name: z.string().min(2).max(140).optional(),
    subtype: z.string().max(40).nullish(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const accountQuerySchema = z.object({
  type: accountTypeSchema.optional(),
  activeOnly: z.coerce.boolean().default(true),
  search: z.string().max(80).optional(),
});

export const journalLineInputSchema = z
  .object({
    accountId: uuidSchema,
    debit: moneySchema.default('0.00'),
    credit: moneySchema.default('0.00'),
    branchId: uuidSchema.nullish(),
    customerId: uuidSchema.nullish(),
    supplierId: uuidSchema.nullish(),
    memo: z.string().max(240).optional(),
  })
  .refine(
    (l) => (Number(l.debit) > 0 && Number(l.credit) === 0) || (Number(l.credit) > 0 && Number(l.debit) === 0),
    { message: 'Each line must have either a positive debit or a positive credit (not both)' },
  );

export const createJournalEntrySchema = z.object({
  entryDate: z.string().date().optional(),
  branchId: uuidSchema.nullish(),
  memo: z.string().min(3).max(300),
  lines: z.array(journalLineInputSchema).min(2).max(100),
});
export type CreateJournalEntryRequest = z.infer<typeof createJournalEntrySchema>;

export const journalQuerySchema = listQuerySchema.extend({
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  sourceType: z
    .enum([
      'manual',
      'sale',
      'sale_void',
      'sale_return',
      'customer_payment',
      'grn',
      'purchase_invoice',
      'supplier_payment',
      'cheque_clear',
      'cheque_bounce',
      'expense',
      'bank_transfer',
      'period_close',
      'reversal',
    ])
    .optional(),
  accountId: uuidSchema.optional(),
  status: z.enum(['posted', 'reversed']).optional(),
});

export const reverseJournalSchema = z.object({
  reason: z.string().min(3).max(300),
  entryDate: z.string().date().optional(),
});

export const createFinancialPeriodSchema = z
  .object({
    name: z.string().min(2).max(60),
    startsOn: z.string().date(),
    endsOn: z.string().date(),
    notes: z.string().max(400).optional(),
  })
  .refine((v) => v.endsOn >= v.startsOn, {
    message: 'End date must be on or after start date',
    path: ['endsOn'],
  });

export const closeFinancialPeriodSchema = z.object({
  notes: z.string().max(400).optional(),
});

/** ---------------- Banking & Cash Transfers (Phase 3) ---------------- */

export const createBankAccountSchema = z.object({
  bankName: z.string().min(2).max(120),
  branchName: z.string().max(120).optional(),
  accountNo: z.string().min(3).max(40),
  accountName: z.string().min(2).max(140),
  currency: z.string().length(3).default('LKR'),
  openingBalance: z
    .string()
    .regex(/^-?\d{1,13}(\.\d{1,2})?$/, 'Invalid monetary amount')
    .default('0.00'),
  isDefault: z.boolean().default(false),
});
export type CreateBankAccountRequest = z.infer<typeof createBankAccountSchema>;

export const updateBankAccountSchema = z
  .object({
    bankName: z.string().min(2).max(120).optional(),
    branchName: z.string().max(120).nullish(),
    accountName: z.string().min(2).max(140).optional(),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const bankTransactionQuerySchema = listQuerySchema.extend({
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  reconciled: z.enum(['true', 'false']).optional(),
});

export const reconcileTransactionSchema = z.object({
  reconciled: z.boolean(),
});

export const createCashTransferSchema = z
  .object({
    kind: z.enum(['cash_to_bank', 'bank_to_cash', 'bank_to_bank']),
    fromBankAccountId: uuidSchema.optional(),
    toBankAccountId: uuidSchema.optional(),
    branchId: uuidSchema.optional(),
    amount: moneySchema.refine((v) => Number(v) > 0, 'Amount must be greater than zero'),
    transferDate: z.string().date().optional(),
    reference: z.string().max(120).optional(),
    description: z.string().max(300).optional(),
  })
  .refine(
    (v) => {
      if (v.kind === 'cash_to_bank') return Boolean(v.toBankAccountId);
      if (v.kind === 'bank_to_cash') return Boolean(v.fromBankAccountId);
      return Boolean(v.fromBankAccountId && v.toBankAccountId && v.fromBankAccountId !== v.toBankAccountId);
    },
    { message: 'Provide the required source/destination bank account(s)' },
  );
export type CreateCashTransferRequest = z.infer<typeof createCashTransferSchema>;

/** ---------------- Cheques / PDC Lifecycle (Phase 3) ---------------- */

export const createChequeSchema = z.object({
  direction: z.enum(['received', 'issued']),
  branchId: uuidSchema.optional(),
  bankAccountId: uuidSchema.optional(),
  chequeBankName: z.string().min(2).max(120),
  chequeNo: z.string().min(2).max(40),
  chequeDate: z.string().date().optional(),
  dueDate: z.string().date(),
  payeePayerName: z.string().min(2).max(160),
  customerId: uuidSchema.nullish(),
  supplierId: uuidSchema.nullish(),
  amount: moneySchema.refine((v) => Number(v) > 0, 'Amount must be greater than zero'),
  notes: z.string().max(500).optional(),
});
export type CreateChequeRequest = z.infer<typeof createChequeSchema>;

export const chequeQuerySchema = listQuerySchema.extend({
  direction: z.enum(['received', 'issued']).optional(),
  status: z
    .enum(['draft', 'issued', 'received', 'deposited', 'cleared', 'returned', 'cancelled', 'replaced'])
    .optional(),
  fromDue: z.string().date().optional(),
  toDue: z.string().date().optional(),
  customerId: uuidSchema.optional(),
  supplierId: uuidSchema.optional(),
});

export const depositChequeSchema = z.object({
  bankAccountId: uuidSchema,
  depositDate: z.string().date().optional(),
  notes: z.string().max(300).optional(),
});

export const clearChequeSchema = z.object({
  bankAccountId: uuidSchema.optional(),
  clearedDate: z.string().date().optional(),
  notes: z.string().max(300).optional(),
});

export const bounceChequeSchema = z.object({
  returnedDate: z.string().date().optional(),
  reason: z.string().min(3).max(300),
});

export const replaceChequeSchema = z.object({
  chequeBankName: z.string().min(2).max(120),
  chequeNo: z.string().min(2).max(40),
  chequeDate: z.string().date().optional(),
  dueDate: z.string().date(),
  amount: moneySchema.optional(),
  notes: z.string().max(400).optional(),
});

export const cancelChequeSchema = z.object({
  reason: z.string().max(300).optional(),
});

/** ---------------- Expenses (Phase 3) ---------------- */

export const createExpenseCategorySchema = z.object({
  code: z
    .string()
    .min(2)
    .max(20)
    .regex(/^[A-Z0-9_-]+$/, 'Uppercase letters, numbers, underscores or hyphens'),
  name: z.string().min(2).max(100),
  accountId: uuidSchema.nullish(),
});

export const createExpenseSchema = z.object({
  branchId: uuidSchema,
  categoryId: uuidSchema,
  expenseDate: z.string().date().optional(),
  amount: moneySchema.refine((v) => Number(v) > 0, 'Amount must be greater than zero'),
  paymentMethod: z.enum(['cash', 'card', 'bank_transfer', 'cheque']).default('cash'),
  bankAccountId: uuidSchema.nullish(),
  vendorName: z.string().max(160).optional(),
  description: z.string().min(3).max(400),
  reference: z.string().max(120).optional(),
  receiptUrl: z.string().max(500).optional(),
  recurrence: z.enum(['none', 'weekly', 'monthly', 'quarterly', 'yearly']).default('none'),
  /** When true and caller holds expenses.approve, approves & pays immediately. */
  payImmediately: z.boolean().default(false),
});
export type CreateExpenseRequest = z.infer<typeof createExpenseSchema>;

export const expenseQuerySchema = listQuerySchema.extend({
  status: z.enum(['pending', 'approved', 'paid', 'rejected']).optional(),
  categoryId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
});

export const payExpenseSchema = z.object({
  paymentMethod: z.enum(['cash', 'card', 'bank_transfer', 'cheque']).optional(),
  bankAccountId: uuidSchema.nullish(),
  reference: z.string().max(120).optional(),
});

export const rejectExpenseSchema = z.object({
  reason: z.string().max(300).optional(),
});

/** ---------------- Financial Reports (Phase 3) ---------------- */

export const reportRangeQuerySchema = z.object({
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  branchId: uuidSchema.optional(),
});

export const reportAsOfQuerySchema = z.object({
  asOf: z.string().date().optional(),
  branchId: uuidSchema.optional(),
});

export const ageingQuerySchema = z.object({
  type: z.enum(['customers', 'suppliers']).default('customers'),
  asOf: z.string().date().optional(),
});

/** ---------------- Phase 2 Completion: Catalog, Transfers, Counts, Shifts, Held Bills ---------------- */

export const createCategorySchema = z.object({
  name: z.string().min(2).max(100),
  parentId: uuidSchema.nullish(),
});

export const createBrandSchema = z.object({
  name: z.string().min(2).max(100),
});

export const createUnitSchema = z.object({
  name: z.string().min(2).max(60),
  abbreviation: z.string().min(1).max(12),
  kind: z.enum(['piece', 'mass', 'volume', 'length', 'area', 'count']).default('piece'),
  decimals: z.coerce.number().int().min(0).max(4).default(0),
});

export const createUnitConversionSchema = z
  .object({
    productId: uuidSchema.nullish(),
    fromUnitId: uuidSchema,
    toUnitId: uuidSchema,
    factor: z.coerce
      .string()
      .regex(/^\d{1,12}(\.\d{1,6})?$/, 'Invalid conversion factor')
      .refine((v) => Number(v) > 0, 'Factor must be greater than zero'),
  })
  .refine((v) => v.fromUnitId !== v.toUnitId, {
    message: 'Source and target units must differ',
    path: ['toUnitId'],
  });

export const importProductsCsvSchema = z.object({
  csv: z.string().min(10).max(2_000_000),
});

export const createStockTransferSchema = z
  .object({
    fromWarehouseId: uuidSchema,
    toWarehouseId: uuidSchema,
    items: z
      .array(
        z.object({
          productId: uuidSchema,
          qty: quantitySchema.refine((v) => Number(v) > 0, 'Quantity must be positive'),
        }),
      )
      .min(1)
      .max(200),
    notes: z.string().max(400).optional(),
  })
  .refine((v) => v.fromWarehouseId !== v.toWarehouseId, {
    message: 'Source and destination warehouses must differ',
    path: ['toWarehouseId'],
  });

export const stockTransferQuerySchema = listQuerySchema.extend({
  status: z.enum(['draft', 'in_transit', 'received', 'cancelled']).optional(),
});

export const createStockCountSchema = z.object({
  warehouseId: uuidSchema,
  notes: z.string().max(400).optional(),
});

export const updateStockCountItemsSchema = z.object({
  items: z
    .array(
      z.object({
        productId: uuidSchema,
        countedQty: quantitySchema.refine((v) => Number(v) >= 0, 'Counted quantity cannot be negative'),
      }),
    )
    .min(1)
    .max(500),
});

export const stockCountQuerySchema = listQuerySchema.extend({
  status: z.enum(['in_progress', 'completed', 'cancelled']).optional(),
  warehouseId: uuidSchema.optional(),
});

export const createHeldSaleSchema = z.object({
  branchId: uuidSchema,
  label: z.string().min(1).max(120),
  customerId: uuidSchema.nullish(),
  items: z
    .array(
      z.object({
        productId: uuidSchema,
        sku: z.string().max(60),
        name: z.string().max(200),
        unitAbbr: z.string().max(20),
        retailPrice: moneySchema,
        wholesalePrice: moneySchema,
        contractorPrice: moneySchema,
        minSellPrice: moneySchema,
        taxRate: z.coerce.string().default('0'),
        qty: z.coerce.string().regex(/^\d{1,10}(\.\d{1,4})?$/),
        discountPct: z.coerce.number().min(0).max(100).default(0),
      }),
    )
    .min(1)
    .max(200),
  invoiceDiscount: moneySchema.default('0.00'),
  notes: z.string().max(300).optional(),
});

export const heldSaleQuerySchema = z.object({
  branchId: uuidSchema.optional(),
});

export const openShiftSchema = z.object({
  branchId: uuidSchema,
  openingFloat: moneySchema.default('0.00'),
  notes: z.string().max(300).optional(),
});

export const closeShiftSchema = z.object({
  countedCash: moneySchema,
  notes: z.string().max(300).optional(),
});

export const shiftQuerySchema = listQuerySchema.extend({
  status: z.enum(['open', 'closed']).optional(),
  branchId: uuidSchema.optional(),
});

export const globalSearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(80),
});

/** ---------------- Phase 5: Offline-First POS Sync ---------------- */

export const syncSnapshotQuerySchema = z.object({
  branchId: uuidSchema.optional(),
});

export const offlineSaleItemSchema = z.object({
  productId: uuidSchema,
  qty: z.coerce.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'Invalid quantity'),
  discountPct: z.coerce.number().min(0).max(100).default(0),
  /** Snapshot unit price the cashier billed offline — compared to live price for drift detection. */
  expectedUnitPrice: moneySchema,
});

export const offlineSaleEventSchema = z.object({
  idempotencyKey: z.string().min(8).max(128),
  localReceiptNo: z.string().min(3).max(60),
  branchId: uuidSchema,
  occurredAt: z.string().datetime({ offset: true }),
  customerId: uuidSchema.nullish(),
  items: z.array(offlineSaleItemSchema).min(1).max(200),
  invoiceDiscount: moneySchema.default('0.00'),
  deliveryCharge: moneySchema.default('0.00'),
  /** Offline POS supports cash sales only (credit/cheque checks require live server). */
  payments: z
    .array(
      z.object({
        method: z.enum(['cash']),
        amount: moneySchema,
        reference: z.string().max(120).optional(),
      }),
    )
    .min(1)
    .max(5),
  offlineTotal: moneySchema,
});

export const syncPushSchema = z.object({
  deviceKey: z.string().min(4).max(128),
  batchId: uuidSchema,
  events: z.array(offlineSaleEventSchema).min(1).max(100),
});
export type SyncPushRequest = z.infer<typeof syncPushSchema>;

export const syncEventQuerySchema = listQuerySchema.extend({
  status: z.enum(['pending', 'applied', 'conflict', 'resolved', 'discarded']).optional(),
  deviceKey: z.string().max(128).optional(),
});

export const resolveSyncConflictSchema = z.object({
  action: z.enum(['apply_current_price', 'apply_allow_negative_stock', 'discard']),
  note: z.string().min(3).max(400),
});
export type ResolveSyncConflictRequest = z.infer<typeof resolveSyncConflictSchema>;

/** ---------------- Phase 4: Quotations ---------------- */

export const quoteItemInputSchema = z.object({
  productId: uuidSchema,
  qty: z.coerce.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'Invalid quantity'),
  discountPct: z.coerce.number().min(0).max(100).default(0),
  isAlternative: z.boolean().default(false),
  note: z.string().max(240).optional(),
});

export const createQuotationSchema = z.object({
  branchId: uuidSchema,
  customerId: uuidSchema.nullish(),
  customerName: z.string().min(2).max(160).optional(),
  priceKind: z.enum(['retail', 'wholesale', 'contractor']).default('retail'),
  items: z.array(quoteItemInputSchema).min(1).max(200),
  deliveryCharge: moneySchema.default('0.00'),
  validDays: z.coerce.number().int().min(1).max(90).default(14),
  notes: z.string().max(500).optional(),
});
export type CreateQuotationRequest = z.infer<typeof createQuotationSchema>;

/**
 * Revise keeps the original quote's customer, tier, delivery charge and
 * validity when the client omits them — only `items` is mandatory. The
 * service back-fills preserved values before recomputation.
 *
 * NOTE: fields are re-declared with `.optional()` and WITHOUT `.default()` —
 * in Zod 4, `.partial()` does NOT neutralize defaults, so a `.default()` field
 * would silently inject its default into every revise request and clobber
 * the preserved original values.
 */
export const reviseQuotationSchema = createQuotationSchema
  .omit({ branchId: true, customerId: true, customerName: true, priceKind: true, deliveryCharge: true, validDays: true, notes: true })
  .extend({
    customerId: uuidSchema.nullish(),
    customerName: z.string().min(2).max(160).optional(),
    priceKind: z.enum(['retail', 'wholesale', 'contractor']).optional(),
    deliveryCharge: moneySchema.optional(),
    validDays: z.coerce.number().int().min(1).max(90).optional(),
    notes: z.string().max(500).optional(),
  });

export const quotationQuerySchema = listQuerySchema.extend({
  status: z.enum(['draft', 'sent', 'accepted', 'rejected', 'expired', 'converted']).optional(),
  customerId: uuidSchema.optional(),
});

export const quoteDecisionSchema = z.object({
  reason: z.string().max(300).optional(),
});

/** ---------------- Phase 4: Deliveries ---------------- */

export const createVehicleSchema = z.object({
  regNo: z.string().min(3).max(20),
  model: z.string().max(80).optional(),
  capacity: quantitySchema.optional(),
  notes: z.string().max(300).optional(),
});

export const createDriverSchema = z.object({
  name: z.string().min(3).max(120),
  phone: z.string().min(7).max(20),
  licenseNo: z.string().max(40).optional(),
  notes: z.string().max(300).optional(),
});

export const deliveryItemInputSchema = z.object({
  productId: uuidSchema,
  qty: z.coerce.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'Invalid quantity'),
  note: z.string().max(240).optional(),
});

export const createDeliverySchema = z.object({
  branchId: uuidSchema,
  customerId: uuidSchema.nullish(),
  customerName: z.string().min(2).max(160),
  salesInvoiceId: uuidSchema.nullish(),
  quotationId: uuidSchema.nullish(),
  address: z.string().min(5).max(400),
  zone: z.string().max(80).optional(),
  phone: z.string().max(20).optional(),
  deliveryCharge: moneySchema.default('0.00'),
  scheduledDate: z.string().date().optional(),
  notes: z.string().max(500).optional(),
  items: z.array(deliveryItemInputSchema).min(1).max(100),
});
export type CreateDeliveryRequest = z.infer<typeof createDeliverySchema>;

export const scheduleDeliverySchema = z.object({
  vehicleId: uuidSchema,
  driverId: uuidSchema,
  scheduledDate: z.string().date().optional(),
  notes: z.string().max(400).optional(),
});

export const partialDeliverSchema = z.object({
  receiverName: z.string().min(2).max(120),
  nicNo: z.string().max(20).optional(),
  note: z.string().max(300).optional(),
  deliveredQty: z
    .array(z.object({ productId: uuidSchema, qty: quantitySchema }))
    .max(100)
    .optional(), // omitted = deliver everything remaining
});

export const failDeliverySchema = z.object({
  reason: z.string().min(3).max(300),
});

export const deliveryQuerySchema = listQuerySchema.extend({
  status: z.enum(['pending', 'scheduled', 'loading', 'dispatched', 'delivered', 'failed', 'cancelled']).optional(),
  scheduledDate: z.string().date().optional(),
  vehicleId: uuidSchema.optional(),
  customerId: uuidSchema.optional(),
});

/** ---------------- Phase 4: Promotions ---------------- */

export const createPromotionSchema = z
  .object({
    name: z.string().min(3).max(120),
    promoType: z.enum(['percent', 'fixed', 'bulk', 'bundle', 'package']),
    value: moneySchema.default('0.00'),
    minQty: quantitySchema.default('1'),
    bundlePrice: moneySchema.nullish(),
    startsOn: z.string().date().optional(),
    endsOn: z.string().date().optional(),
    customerScope: z.enum(['all', 'retail', 'wholesale', 'contractor']).default('all'),
    marginFloorPct: z.coerce.number().min(0).max(100).default(0),
    productIds: z.array(uuidSchema).min(1).max(200),
    anchorProductId: uuidSchema.nullish(),
    notes: z.string().max(400).optional(),
  })
  .refine((v) => v.promoType !== 'bundle' || v.bundlePrice !== undefined, {
    message: 'Bundle promotions require a bundlePrice',
    path: ['bundlePrice'],
  });
export type CreatePromotionRequest = z.infer<typeof createPromotionSchema>;

export const promotionQuerySchema = listQuerySchema.extend({
  status: z.enum(['active', 'paused', 'ended']).optional(),
});

export const updatePromotionSchema = z
  .object({
    status: z.enum(['active', 'paused', 'ended']).optional(),
    endsOn: z.string().date().nullish(),
    notes: z.string().max(400).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

/** ---------------- Phase 4: CRM ---------------- */

export const createLeadSchema = z.object({
  name: z.string().min(3).max(120),
  phone: z.string().min(7).max(20),
  email: emailSchema.nullish(),
  source: z.enum(['walk_in', 'referral', 'facebook', 'whatsapp', 'site_visit', 'other']).default('walk_in'),
  interest: z.string().max(240).optional(),
  nextFollowupAt: z.string().date().optional(),
  notes: z.string().max(500).optional(),
});
export type CreateLeadRequest = z.infer<typeof createLeadSchema>;

export const updateLeadSchema = z
  .object({
    status: z.enum(['new', 'contacted', 'qualified', 'converted', 'lost']).optional(),
    interest: z.string().max(240).optional(),
    nextFollowupAt: z.string().date().nullish(),
    assignedTo: uuidSchema.nullish(),
    notes: z.string().max(500).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const leadQuerySchema = listQuerySchema.extend({
  status: z.enum(['new', 'contacted', 'qualified', 'converted', 'lost']).optional(),
});

export const createFollowupSchema = z.object({
  customerId: uuidSchema,
  channel: z.enum(['call', 'visit', 'whatsapp', 'email']),
  summary: z.string().min(3).max(400),
  nextFollowupAt: z.string().date().optional(),
});

export const followupQuerySchema = listQuerySchema.extend({
  customerId: uuidSchema.optional(),
});

export const inactiveCustomersQuerySchema = z.object({
  days: z.coerce.number().int().min(7).max(365).default(60),
});

/** ---------------- Phase 4: Notifications ---------------- */

export const notificationQuerySchema = z.object({
  unreadOnly: z.coerce.boolean().default(true),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const markNotificationsSchema = z.object({
  ids: z.array(uuidSchema).max(100).optional(), // omitted = all unread for this user
});

/** ---------------- Phase 6: Hinton AI ---------------- */

/** Period windows the deterministic tools understand (Asia/Colombo based). */
export const aiPeriodEnum = z.enum(['today', '7d', '30d', 'mtd', 'last_month']);

export const createConversationSchema = z.object({
  title: z.string().min(2).max(120).optional(),
});

export const chatMessageSchema = z.object({
  content: z.string().min(1).max(2000),
});

/** Direct tool execution (the desktop "run a report" buttons). */
export const toolExecuteSchema = z.object({
  arguments: z.record(z.string(), z.unknown()).default({}),
});

export const toolNameParamSchema = z.object({
  name: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9_]+$/, 'Tool names are lowercase snake_case'),
});

export const recommendationQuerySchema = listQuerySchema.extend({
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
  kind: z.enum(['reorder', 'price_change', 'followup', 'cash_alert', 'stock_alert']).optional(),
});

/** Human decision on an AI proposal (spec §21: nothing mutates without this). */
export const recommendationDecisionSchema = z.object({
  note: z.string().max(300).optional(),
});

export const reportGenerateSchema = z.object({
  period: z.enum(['daily', 'weekly', 'monthly']).default('daily'),
});
