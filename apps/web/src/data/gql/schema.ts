export type Maybe<T> = T | null;
export type InputMaybe<T> = Maybe<T>;
/** All built-in and custom scalars, mapped to their actual values */
export type Scalars = {
  ID: { input: string; output: string };
  String: { input: string; output: string };
  Boolean: { input: boolean; output: boolean };
  Int: { input: number; output: number };
  Float: { input: number; output: number };
  DateTime: { input: string; output: string };
};

export type AddPurchasePaymentInput = {
  amount: Scalars["String"]["input"];
  clientRequestId?: InputMaybe<Scalars["ID"]["input"]>;
  paidAt?: InputMaybe<Scalars["DateTime"]["input"]>;
  paymentMethod: PaymentMethod;
  purchaseId: Scalars["ID"]["input"];
  reference?: InputMaybe<Scalars["String"]["input"]>;
};

export type AdjustStockInput = {
  clientRequestId: Scalars["ID"]["input"];
  location: StockLocation;
  physicalQty: Scalars["String"]["input"];
  productId: Scalars["ID"]["input"];
  reason: Scalars["String"]["input"];
  systemQty?: InputMaybe<Scalars["String"]["input"]>;
};

export type AuditEvent = {
  __typename?: "AuditEvent";
  actor?: Maybe<User>;
  createdAt: Scalars["DateTime"]["output"];
  device?: Maybe<Device>;
  deviceId?: Maybe<Scalars["ID"]["output"]>;
  entityId?: Maybe<Scalars["ID"]["output"]>;
  entityType?: Maybe<Scalars["String"]["output"]>;
  eventType: Scalars["String"]["output"];
  id: Scalars["ID"]["output"];
  metadata: Scalars["String"]["output"];
  retentionUntil: Scalars["DateTime"]["output"];
};

export type AuditEventFilter = {
  actorUserId?: InputMaybe<Scalars["ID"]["input"]>;
  deviceId?: InputMaybe<Scalars["ID"]["input"]>;
  entityId?: InputMaybe<Scalars["ID"]["input"]>;
  entityType?: InputMaybe<Scalars["String"]["input"]>;
  eventType?: InputMaybe<Scalars["String"]["input"]>;
  range?: InputMaybe<DateRangeInput>;
};

export type AuditEventPage = {
  __typename?: "AuditEventPage";
  items: Array<AuditEvent>;
  pageInfo: PageInfo;
};

export type AuthPayload = {
  __typename?: "AuthPayload";
  accessExpiresAt: Scalars["DateTime"]["output"];
  accessToken?: Maybe<Scalars["String"]["output"]>;
  device?: Maybe<Device>;
  graceUntil?: Maybe<Scalars["DateTime"]["output"]>;
  keySet: Array<PasetoKey>;
  offlineExpiresAt?: Maybe<Scalars["DateTime"]["output"]>;
  offlineToken?: Maybe<Scalars["String"]["output"]>;
  refreshExpiresAt?: Maybe<Scalars["DateTime"]["output"]>;
  refreshToken?: Maybe<Scalars["String"]["output"]>;
  serverTime: Scalars["DateTime"]["output"];
  user: User;
};

export type CashFlow = {
  __typename?: "CashFlow";
  amount: Scalars["String"]["output"];
  category: CashFlowCategory;
  createdAt: Scalars["DateTime"]["output"];
  createdBy: User;
  id: Scalars["ID"]["output"];
  notes?: Maybe<Scalars["String"]["output"]>;
  paymentMethod: PaymentMethod;
  referenceId?: Maybe<Scalars["ID"]["output"]>;
  referenceType: CashFlowReferenceType;
  shiftId?: Maybe<Scalars["ID"]["output"]>;
  source: CashFlowSource;
  type: CashFlowType;
};

export enum CashFlowCategory {
  Capital = "CAPITAL",
  DebtPayment = "DEBT_PAYMENT",
  Expense = "EXPENSE",
  Other = "OTHER",
  Purchase = "PURCHASE",
  Refund = "REFUND",
  Sales = "SALES",
}

export type CashFlowFilter = {
  category?: InputMaybe<CashFlowCategory>;
  paymentMethod?: InputMaybe<PaymentMethod>;
  range?: InputMaybe<DateRangeInput>;
  source?: InputMaybe<CashFlowSource>;
  type?: InputMaybe<CashFlowType>;
};

export type CashFlowPage = {
  __typename?: "CashFlowPage";
  items: Array<CashFlow>;
  pageInfo: PageInfo;
};

export enum CashFlowReferenceType {
  Manual = "MANUAL",
  PurchaseCancel = "PURCHASE_CANCEL",
  PurchasePayment = "PURCHASE_PAYMENT",
  SalePayment = "SALE_PAYMENT",
  SaleReturn = "SALE_RETURN",
}

export enum CashFlowSource {
  Auto = "AUTO",
  Manual = "MANUAL",
}

export enum CashFlowType {
  In = "IN",
  Out = "OUT",
}

export type CashierShift = {
  __typename?: "CashierShift";
  actualCash?: Maybe<Scalars["String"]["output"]>;
  closedAt?: Maybe<Scalars["DateTime"]["output"]>;
  closedAtClient?: Maybe<Scalars["DateTime"]["output"]>;
  createdAt: Scalars["DateTime"]["output"];
  device?: Maybe<Device>;
  deviceId?: Maybe<Scalars["ID"]["output"]>;
  expectedCash?: Maybe<Scalars["String"]["output"]>;
  id: Scalars["ID"]["output"];
  openedAt: Scalars["DateTime"]["output"];
  openedAtClient?: Maybe<Scalars["DateTime"]["output"]>;
  openingCash: Scalars["String"]["output"];
  receivedAt: Scalars["DateTime"]["output"];
  source: ShiftSource;
  status: ShiftStatus;
  updatedAt: Scalars["DateTime"]["output"];
  user: User;
  userId: Scalars["ID"]["output"];
};

export enum CatalogEntityType {
  Category = "CATEGORY",
  Product = "PRODUCT",
  Supplier = "SUPPLIER",
}

export type CatalogSyncPayload = {
  __typename?: "CatalogSyncPayload";
  categories: Array<Category>;
  products: Array<Product>;
  serverTime: Scalars["DateTime"]["output"];
  suppliers: Array<Supplier>;
  tombstones: Array<CatalogTombstone>;
};

export type CatalogTombstone = {
  __typename?: "CatalogTombstone";
  deletedAt: Scalars["DateTime"]["output"];
  entityId: Scalars["ID"]["output"];
  entityType: CatalogEntityType;
};

export type Category = {
  __typename?: "Category";
  createdAt: Scalars["DateTime"]["output"];
  id: Scalars["ID"]["output"];
  name: Scalars["String"]["output"];
  updatedAt: Scalars["DateTime"]["output"];
};

export type CategoryInput = {
  clientRequestId?: InputMaybe<Scalars["ID"]["input"]>;
  name: Scalars["String"]["input"];
};

export type ChangePasswordInput = {
  currentPassword: Scalars["String"]["input"];
  newPassword: Scalars["String"]["input"];
};

export type CloseShiftInput = {
  actualCash: Scalars["String"]["input"];
  closedAtClient?: InputMaybe<Scalars["DateTime"]["input"]>;
  shiftId: Scalars["ID"]["input"];
};

export type CreateCashFlowInput = {
  amount: Scalars["String"]["input"];
  category: CashFlowCategory;
  clientRequestId?: InputMaybe<Scalars["ID"]["input"]>;
  notes?: InputMaybe<Scalars["String"]["input"]>;
  paymentMethod: PaymentMethod;
  type: CashFlowType;
};

export type CreateOpnameInput = {
  clientRequestId: Scalars["ID"]["input"];
  items: Array<OpnameItemInput>;
  location: StockLocation;
};

export type CreateProductInput = {
  baseUnit: Scalars["String"]["input"];
  categoryId: Scalars["ID"]["input"];
  clientRequestId?: InputMaybe<Scalars["ID"]["input"]>;
  name: Scalars["String"]["input"];
  sku: Scalars["String"]["input"];
  thresholds?: InputMaybe<Array<StockThresholdInput>>;
  units: Array<ProductUnitInput>;
};

export type CreatePurchaseInput = {
  clientRequestId?: InputMaybe<Scalars["ID"]["input"]>;
  dueDate?: InputMaybe<Scalars["String"]["input"]>;
  items: Array<PurchaseItemInput>;
  supplierId: Scalars["ID"]["input"];
  supplierInvoiceNo?: InputMaybe<Scalars["String"]["input"]>;
};

export type CreateSaleInput = {
  clientCreatedAt?: InputMaybe<Scalars["DateTime"]["input"]>;
  clientOrderId?: InputMaybe<Scalars["ID"]["input"]>;
  clientSeq?: InputMaybe<Scalars["String"]["input"]>;
  customerId?: InputMaybe<Scalars["ID"]["input"]>;
  items: Array<CreateSaleItemInput>;
  payments: Array<SalePaymentInput>;
  shiftId: Scalars["ID"]["input"];
  signature?: InputMaybe<Scalars["String"]["input"]>;
};

export type CreateSaleItemInput = {
  discount?: InputMaybe<Scalars["String"]["input"]>;
  productId: Scalars["ID"]["input"];
  productUnitId: Scalars["ID"]["input"];
  qty: Scalars["String"]["input"];
  unitPrice: Scalars["String"]["input"];
};

export type CreateSaleReturnInput = {
  clientReturnId?: InputMaybe<Scalars["String"]["input"]>;
  items: Array<CreateSaleReturnItemInput>;
  reason: Scalars["String"]["input"];
  refundMethod?: InputMaybe<PaymentMethod>;
  saleId: Scalars["ID"]["input"];
};

export type CreateSaleReturnItemInput = {
  qty: Scalars["String"]["input"];
  saleItemId: Scalars["ID"]["input"];
};

export type CreateTransferInput = {
  clientRequestId: Scalars["ID"]["input"];
  fromLocation: StockLocation;
  items: Array<TransferItemInput>;
  toLocation: StockLocation;
};

export type CreateUserInput = {
  clientRequestId?: InputMaybe<Scalars["ID"]["input"]>;
  name: Scalars["String"]["input"];
  password: Scalars["String"]["input"];
  role: UserRole;
  username: Scalars["String"]["input"];
};

export type Customer = {
  __typename?: "Customer";
  address?: Maybe<Scalars["String"]["output"]>;
  createdAt: Scalars["DateTime"]["output"];
  id: Scalars["ID"]["output"];
  isActive: Scalars["Boolean"]["output"];
  name: Scalars["String"]["output"];
  notes?: Maybe<Scalars["String"]["output"]>;
  outstandingReceivable: Scalars["String"]["output"];
  phone?: Maybe<Scalars["String"]["output"]>;
  updatedAt: Scalars["DateTime"]["output"];
};

export type CustomerFilter = {
  isActive?: InputMaybe<Scalars["Boolean"]["input"]>;
  search?: InputMaybe<Scalars["String"]["input"]>;
};

export type CustomerInput = {
  address?: InputMaybe<Scalars["String"]["input"]>;
  clientRequestId?: InputMaybe<Scalars["ID"]["input"]>;
  name: Scalars["String"]["input"];
  notes?: InputMaybe<Scalars["String"]["input"]>;
  phone?: InputMaybe<Scalars["String"]["input"]>;
};

export type CustomerPage = {
  __typename?: "CustomerPage";
  items: Array<Customer>;
  pageInfo: PageInfo;
};

export type DashboardSummary = {
  __typename?: "DashboardSummary";
  asOf: Scalars["DateTime"]["output"];
  cogsTotal?: Maybe<Scalars["String"]["output"]>;
  grossProfit?: Maybe<Scalars["String"]["output"]>;
  lowStock: Array<StockBalance>;
  marginPercent?: Maybe<Scalars["String"]["output"]>;
  payablesDue: Array<Payable>;
  pendingOpnames: Array<StockOpname>;
  pendingTransfers: Array<StockTransfer>;
  recentSales: Array<Sale>;
  salesSeries: Array<SalesSeriesPoint>;
  salesTotal: Scalars["String"]["output"];
  stockStatus: StockStatusCounts;
};

export type DateRangeInput = {
  from?: InputMaybe<Scalars["DateTime"]["input"]>;
  to?: InputMaybe<Scalars["DateTime"]["input"]>;
};

export type Device = {
  __typename?: "Device";
  createdAt: Scalars["DateTime"]["output"];
  enrolledAt?: Maybe<Scalars["DateTime"]["output"]>;
  enrolledBy: User;
  id: Scalars["ID"]["output"];
  keys: Array<DeviceKey>;
  lastSeenAt?: Maybe<Scalars["DateTime"]["output"]>;
  name: Scalars["String"]["output"];
  platform: DevicePlatform;
  revokedAt?: Maybe<Scalars["DateTime"]["output"]>;
  status: DeviceStatus;
  updatedAt: Scalars["DateTime"]["output"];
};

export type DeviceFilter = {
  platform?: InputMaybe<DevicePlatform>;
  search?: InputMaybe<Scalars["String"]["input"]>;
  status?: InputMaybe<DeviceStatus>;
};

export type DeviceKey = {
  __typename?: "DeviceKey";
  acceptedUntil?: Maybe<Scalars["DateTime"]["output"]>;
  activatedAt?: Maybe<Scalars["DateTime"]["output"]>;
  createdAt: Scalars["DateTime"]["output"];
  deviceId: Scalars["ID"]["output"];
  id: Scalars["ID"]["output"];
  keyAlg: Scalars["String"]["output"];
  keyId: Scalars["String"]["output"];
  publicKey: Scalars["String"]["output"];
  retiredAt?: Maybe<Scalars["DateTime"]["output"]>;
  revokedAt?: Maybe<Scalars["DateTime"]["output"]>;
  status: DeviceKeyStatus;
};

export enum DeviceKeyStatus {
  Active = "ACTIVE",
  Retired = "RETIRED",
  Revoked = "REVOKED",
}

export type DevicePage = {
  __typename?: "DevicePage";
  items: Array<Device>;
  pageInfo: PageInfo;
};

export enum DevicePlatform {
  Android = "ANDROID",
  Tauri = "TAURI",
}

export enum DeviceStatus {
  Active = "ACTIVE",
  Pending = "PENDING",
  Revoked = "REVOKED",
}

export type EnrollDeviceInput = {
  keyId: Scalars["String"]["input"];
  name: Scalars["String"]["input"];
  password: Scalars["String"]["input"];
  platform: DevicePlatform;
  publicKey: Scalars["String"]["input"];
  username: Scalars["String"]["input"];
};

export type FinanceCategoryRow = {
  __typename?: "FinanceCategoryRow";
  amount: Scalars["String"]["output"];
  category: CashFlowCategory;
  count: Scalars["Int"]["output"];
  type: CashFlowType;
};

export type FinanceReport = {
  __typename?: "FinanceReport";
  byCategory: Array<FinanceCategoryRow>;
  cashIn: Scalars["String"]["output"];
  cashOut: Scalars["String"]["output"];
  generatedAt: Scalars["DateTime"]["output"];
  netCash: Scalars["String"]["output"];
  payablesOutstanding: Scalars["String"]["output"];
  receivablesOutstanding: Scalars["String"]["output"];
};

export type InventoryReport = {
  __typename?: "InventoryReport";
  generatedAt: Scalars["DateTime"]["output"];
  lowCount: Scalars["Int"]["output"];
  outCount: Scalars["Int"]["output"];
  rows: Array<InventoryReportRow>;
  totalValue: Scalars["String"]["output"];
};

export type InventoryReportRow = {
  __typename?: "InventoryReportRow";
  adjustedQty: Scalars["String"]["output"];
  avgCost: Scalars["String"]["output"];
  closingQty: Scalars["String"]["output"];
  location: StockLocation;
  minQty?: Maybe<Scalars["String"]["output"]>;
  openingQty: Scalars["String"]["output"];
  product: Product;
  receivedQty: Scalars["String"]["output"];
  soldQty: Scalars["String"]["output"];
  status: StockStatus;
  value: Scalars["String"]["output"];
};

export type LoginInput = {
  password: Scalars["String"]["input"];
  username: Scalars["String"]["input"];
};

export enum MovementReferenceType {
  Manual = "MANUAL",
  Opname = "OPNAME",
  Purchase = "PURCHASE",
  Return = "RETURN",
  Sale = "SALE",
  Transfer = "TRANSFER",
}

export type Mutation = {
  __typename?: "Mutation";
  addPurchasePayment: Purchase;
  adjustStock: StockPayload;
  approveDevice: Device;
  approveOpname: StockOpname;
  cancelPurchase: Purchase;
  cancelTransfer: StockTransfer;
  changePassword: Scalars["Boolean"]["output"];
  closeShift: CashierShift;
  completeTransfer: StockTransfer;
  createCashFlow: CashFlow;
  createCategory: Category;
  createCustomer: Customer;
  createOpname: StockOpname;
  createProduct: Product;
  createPurchase: Purchase;
  createSale: SalePayload;
  createSaleReturn: SaleReturn;
  createSupplier: Supplier;
  createTransfer: StockTransfer;
  createUser: User;
  enrollDevice: AuthPayload;
  login: AuthPayload;
  logout: Scalars["Boolean"]["output"];
  openShift: CashierShift;
  receiveStock: StockPayload;
  refresh: AuthPayload;
  rejectOpname: StockOpname;
  resetUserPassword: ResetUserPasswordPayload;
  revokeDevice: Device;
  revokeSession: Scalars["Boolean"]["output"];
  rotateDeviceKey: Device;
  setCustomerActive: Customer;
  setProductActive: Product;
  setSupplierActive: Supplier;
  setUserActive: User;
  submitOpname: StockOpname;
  syncOfflineBatch: SyncOfflineBatchPayload;
  updateCategory: Category;
  updateCustomer: Customer;
  updateOpname: StockOpname;
  updateProduct: Product;
  updateReceiptSettings: ReceiptSettings;
  updateStoreSettings: StoreSettings;
  updateSupplier: Supplier;
  updateUser: User;
  upgradeOfflineSession: AuthPayload;
  voidSale: Sale;
};

export type MutationAddPurchasePaymentArgs = {
  input: AddPurchasePaymentInput;
};

export type MutationAdjustStockArgs = {
  input: AdjustStockInput;
};

export type MutationApproveDeviceArgs = {
  deviceId: Scalars["ID"]["input"];
};

export type MutationApproveOpnameArgs = {
  id: Scalars["ID"]["input"];
};

export type MutationCancelPurchaseArgs = {
  id: Scalars["ID"]["input"];
};

export type MutationCancelTransferArgs = {
  id: Scalars["ID"]["input"];
};

export type MutationChangePasswordArgs = {
  input: ChangePasswordInput;
};

export type MutationCloseShiftArgs = {
  input: CloseShiftInput;
};

export type MutationCompleteTransferArgs = {
  id: Scalars["ID"]["input"];
};

export type MutationCreateCashFlowArgs = {
  input: CreateCashFlowInput;
};

export type MutationCreateCategoryArgs = {
  input: CategoryInput;
};

export type MutationCreateCustomerArgs = {
  input: CustomerInput;
};

export type MutationCreateOpnameArgs = {
  input: CreateOpnameInput;
};

export type MutationCreateProductArgs = {
  input: CreateProductInput;
};

export type MutationCreatePurchaseArgs = {
  input: CreatePurchaseInput;
};

export type MutationCreateSaleArgs = {
  input: CreateSaleInput;
};

export type MutationCreateSaleReturnArgs = {
  input: CreateSaleReturnInput;
};

export type MutationCreateSupplierArgs = {
  input: SupplierInput;
};

export type MutationCreateTransferArgs = {
  input: CreateTransferInput;
};

export type MutationCreateUserArgs = {
  input: CreateUserInput;
};

export type MutationEnrollDeviceArgs = {
  input: EnrollDeviceInput;
};

export type MutationLoginArgs = {
  input: LoginInput;
};

export type MutationOpenShiftArgs = {
  input: OpenShiftInput;
};

export type MutationReceiveStockArgs = {
  input: ReceiveStockInput;
};

export type MutationRefreshArgs = {
  input: RefreshInput;
};

export type MutationRejectOpnameArgs = {
  id: Scalars["ID"]["input"];
};

export type MutationResetUserPasswordArgs = {
  id: Scalars["ID"]["input"];
};

export type MutationRevokeDeviceArgs = {
  deviceId: Scalars["ID"]["input"];
};

export type MutationRevokeSessionArgs = {
  sessionId: Scalars["ID"]["input"];
};

export type MutationRotateDeviceKeyArgs = {
  input: RotateDeviceKeyInput;
};

export type MutationSetCustomerActiveArgs = {
  active: Scalars["Boolean"]["input"];
  id: Scalars["ID"]["input"];
};

export type MutationSetProductActiveArgs = {
  active: Scalars["Boolean"]["input"];
  id: Scalars["ID"]["input"];
};

export type MutationSetSupplierActiveArgs = {
  active: Scalars["Boolean"]["input"];
  id: Scalars["ID"]["input"];
};

export type MutationSetUserActiveArgs = {
  active: Scalars["Boolean"]["input"];
  id: Scalars["ID"]["input"];
};

export type MutationSubmitOpnameArgs = {
  id: Scalars["ID"]["input"];
};

export type MutationSyncOfflineBatchArgs = {
  input: SyncOfflineBatchInput;
};

export type MutationUpdateCategoryArgs = {
  id: Scalars["ID"]["input"];
  input: CategoryInput;
};

export type MutationUpdateCustomerArgs = {
  id: Scalars["ID"]["input"];
  input: CustomerInput;
};

export type MutationUpdateOpnameArgs = {
  id: Scalars["ID"]["input"];
  input: UpdateOpnameInput;
};

export type MutationUpdateProductArgs = {
  id: Scalars["ID"]["input"];
  input: UpdateProductInput;
};

export type MutationUpdateReceiptSettingsArgs = {
  input: UpdateReceiptSettingsInput;
};

export type MutationUpdateStoreSettingsArgs = {
  input: UpdateStoreSettingsInput;
};

export type MutationUpdateSupplierArgs = {
  id: Scalars["ID"]["input"];
  input: SupplierInput;
};

export type MutationUpdateUserArgs = {
  id: Scalars["ID"]["input"];
  input: UpdateUserInput;
};

export type MutationUpgradeOfflineSessionArgs = {
  input: UpgradeOfflineSessionInput;
};

export type MutationVoidSaleArgs = {
  id: Scalars["ID"]["input"];
  reason: Scalars["String"]["input"];
};

export type OpenShiftInput = {
  id?: InputMaybe<Scalars["ID"]["input"]>;
  openedAtClient?: InputMaybe<Scalars["DateTime"]["input"]>;
  openingCash: Scalars["String"]["input"];
  userId?: InputMaybe<Scalars["ID"]["input"]>;
};

export type OpnameFilter = {
  location?: InputMaybe<StockLocation>;
  range?: InputMaybe<DateRangeInput>;
  search?: InputMaybe<Scalars["String"]["input"]>;
  status?: InputMaybe<OpnameStatus>;
};

export type OpnameItemInput = {
  physicalQty: Scalars["String"]["input"];
  productId: Scalars["ID"]["input"];
};

export type OpnamePage = {
  __typename?: "OpnamePage";
  items: Array<StockOpname>;
  pageInfo: PageInfo;
};

export enum OpnameStatus {
  Approved = "APPROVED",
  Pending = "PENDING",
  Rejected = "REJECTED",
}

export type PageInfo = {
  __typename?: "PageInfo";
  page: Scalars["Int"]["output"];
  pageSize: Scalars["Int"]["output"];
  total: Scalars["Int"]["output"];
  totalPages: Scalars["Int"]["output"];
};

export type PageInput = {
  page?: InputMaybe<Scalars["Int"]["input"]>;
  pageSize?: InputMaybe<Scalars["Int"]["input"]>;
};

export type PasetoKey = {
  __typename?: "PasetoKey";
  alg: Scalars["String"]["output"];
  kid: Scalars["String"]["output"];
  publicKey: Scalars["String"]["output"];
};

export type Payable = {
  __typename?: "Payable";
  dueDate?: Maybe<Scalars["String"]["output"]>;
  outstanding: Scalars["String"]["output"];
  paid: Scalars["String"]["output"];
  paymentStatus: PaymentStatus;
  purchase: Purchase;
  purchaseNo: Scalars["String"]["output"];
  supplier: Supplier;
  supplierInvoiceNo?: Maybe<Scalars["String"]["output"]>;
  totalAmount: Scalars["String"]["output"];
};

export type PayableFilter = {
  dueBefore?: InputMaybe<Scalars["String"]["input"]>;
  paymentStatus?: InputMaybe<PaymentStatus>;
  search?: InputMaybe<Scalars["String"]["input"]>;
  supplierId?: InputMaybe<Scalars["ID"]["input"]>;
};

export type PayablePage = {
  __typename?: "PayablePage";
  items: Array<Payable>;
  pageInfo: PageInfo;
};

export enum PaymentMethod {
  Cash = "CASH",
  Debit = "DEBIT",
  Qris = "QRIS",
  Transfer = "TRANSFER",
}

export enum PaymentStatus {
  Paid = "PAID",
  Partial = "PARTIAL",
  Unpaid = "UNPAID",
}

export type PosUser = {
  __typename?: "PosUser";
  id: Scalars["ID"]["output"];
  name: Scalars["String"]["output"];
  role: UserRole;
  username: Scalars["String"]["output"];
};

export type Product = {
  __typename?: "Product";
  avgCost?: Maybe<Scalars["String"]["output"]>;
  baseUnit: Scalars["String"]["output"];
  category: Category;
  categoryId: Scalars["ID"]["output"];
  createdAt: Scalars["DateTime"]["output"];
  id: Scalars["ID"]["output"];
  isActive: Scalars["Boolean"]["output"];
  name: Scalars["String"]["output"];
  sku: Scalars["String"]["output"];
  thresholds: Array<ProductStockThreshold>;
  units: Array<ProductUnit>;
  updatedAt: Scalars["DateTime"]["output"];
};

export type ProductFilter = {
  barcode?: InputMaybe<Scalars["String"]["input"]>;
  categoryId?: InputMaybe<Scalars["ID"]["input"]>;
  isActive?: InputMaybe<Scalars["Boolean"]["input"]>;
  location?: InputMaybe<StockLocation>;
  search?: InputMaybe<Scalars["String"]["input"]>;
};

export type ProductPage = {
  __typename?: "ProductPage";
  items: Array<Product>;
  pageInfo: PageInfo;
};

export type ProductStockThreshold = {
  __typename?: "ProductStockThreshold";
  location: StockLocation;
  minQty: Scalars["String"]["output"];
  productId: Scalars["ID"]["output"];
};

export type ProductUnit = {
  __typename?: "ProductUnit";
  barcode?: Maybe<Scalars["String"]["output"]>;
  conversionQty: Scalars["String"]["output"];
  createdAt: Scalars["DateTime"]["output"];
  id: Scalars["ID"]["output"];
  productId: Scalars["ID"]["output"];
  sellingPrice: Scalars["String"]["output"];
  unitName: Scalars["String"]["output"];
  updatedAt: Scalars["DateTime"]["output"];
};

export type ProductUnitInput = {
  barcode?: InputMaybe<Scalars["String"]["input"]>;
  conversionQty: Scalars["String"]["input"];
  productUnitId?: InputMaybe<Scalars["ID"]["input"]>;
  sellingPrice: Scalars["String"]["input"];
  unitName: Scalars["String"]["input"];
};

export type Purchase = {
  __typename?: "Purchase";
  createdAt: Scalars["DateTime"]["output"];
  createdBy: User;
  dueDate?: Maybe<Scalars["String"]["output"]>;
  id: Scalars["ID"]["output"];
  items: Array<PurchaseItem>;
  notes?: Maybe<Scalars["String"]["output"]>;
  outstanding: Scalars["String"]["output"];
  paid: Scalars["String"]["output"];
  paymentStatus: PaymentStatus;
  payments: Array<PurchasePayment>;
  purchaseNo: Scalars["String"]["output"];
  receivedAt: Scalars["DateTime"]["output"];
  status: PurchaseStatus;
  supplier: Supplier;
  supplierId: Scalars["ID"]["output"];
  supplierInvoiceNo?: Maybe<Scalars["String"]["output"]>;
  supplierName: Scalars["String"]["output"];
  totalAmount: Scalars["String"]["output"];
  updatedAt: Scalars["DateTime"]["output"];
};

export type PurchaseFilter = {
  paymentStatus?: InputMaybe<PaymentStatus>;
  range?: InputMaybe<DateRangeInput>;
  search?: InputMaybe<Scalars["String"]["input"]>;
  status?: InputMaybe<PurchaseStatus>;
  supplierId?: InputMaybe<Scalars["ID"]["input"]>;
};

export type PurchaseItem = {
  __typename?: "PurchaseItem";
  id: Scalars["ID"]["output"];
  product: Product;
  productId: Scalars["ID"]["output"];
  productName: Scalars["String"]["output"];
  productUnitId: Scalars["ID"]["output"];
  qty: Scalars["String"]["output"];
  qtyBase: Scalars["String"]["output"];
  subtotal: Scalars["String"]["output"];
  unit: ProductUnit;
  unitCost: Scalars["String"]["output"];
  unitName: Scalars["String"]["output"];
};

export type PurchaseItemInput = {
  productId: Scalars["ID"]["input"];
  productUnitId: Scalars["ID"]["input"];
  qty: Scalars["String"]["input"];
  unitCost: Scalars["String"]["input"];
};

export type PurchasePage = {
  __typename?: "PurchasePage";
  items: Array<Purchase>;
  pageInfo: PageInfo;
};

export type PurchasePayment = {
  __typename?: "PurchasePayment";
  amount: Scalars["String"]["output"];
  createdBy: User;
  id: Scalars["ID"]["output"];
  paidAt: Scalars["DateTime"]["output"];
  paymentMethod: PaymentMethod;
  reference?: Maybe<Scalars["String"]["output"]>;
};

export enum PurchaseStatus {
  Cancelled = "CANCELLED",
  Open = "OPEN",
}

export type Query = {
  __typename?: "Query";
  auditEvents: AuditEventPage;
  cashFlows: CashFlowPage;
  catalogSync: CatalogSyncPayload;
  categories: Array<Category>;
  currentShift?: Maybe<CashierShift>;
  customer?: Maybe<Customer>;
  customers: CustomerPage;
  dashboardSummary: DashboardSummary;
  device?: Maybe<Device>;
  devices: DevicePage;
  financeReport: FinanceReport;
  inventoryReport: InventoryReport;
  lowStockProducts: Array<StockBalance>;
  me: User;
  opname?: Maybe<StockOpname>;
  opnames: OpnamePage;
  payables: PayablePage;
  posUsers: Array<PosUser>;
  product?: Maybe<Product>;
  products: ProductPage;
  purchase?: Maybe<Purchase>;
  purchases: PurchasePage;
  receiptSettings: ReceiptSettings;
  receivables: ReceivablePage;
  sale?: Maybe<Sale>;
  sales: SalePage;
  salesReport: SalesReport;
  sessions: Array<Session>;
  shift?: Maybe<CashierShift>;
  shifts: ShiftPage;
  stockBalances: StockBalancePage;
  stockMovements: StockMovementPage;
  stockSummary: StockSummary;
  storeSettings: StoreSettings;
  supplier?: Maybe<Supplier>;
  suppliers: SupplierPage;
  syncStatus: SyncStatus;
  transfer?: Maybe<StockTransfer>;
  transfers: TransferPage;
  user?: Maybe<User>;
  users: UserPage;
};

export type QueryAuditEventsArgs = {
  filter?: InputMaybe<AuditEventFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryCashFlowsArgs = {
  filter?: InputMaybe<CashFlowFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryCatalogSyncArgs = {
  since?: InputMaybe<Scalars["DateTime"]["input"]>;
};

export type QueryCurrentShiftArgs = {
  userId?: InputMaybe<Scalars["ID"]["input"]>;
};

export type QueryCustomerArgs = {
  id: Scalars["ID"]["input"];
};

export type QueryCustomersArgs = {
  filter?: InputMaybe<CustomerFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryDashboardSummaryArgs = {
  location?: InputMaybe<StockLocation>;
  range?: InputMaybe<DateRangeInput>;
};

export type QueryDeviceArgs = {
  deviceId: Scalars["ID"]["input"];
};

export type QueryDevicesArgs = {
  filter?: InputMaybe<DeviceFilter>;
  page?: InputMaybe<PageInput>;
};

export type QueryFinanceReportArgs = {
  range?: InputMaybe<DateRangeInput>;
};

export type QueryInventoryReportArgs = {
  location?: InputMaybe<StockLocation>;
  range?: InputMaybe<DateRangeInput>;
};

export type QueryLowStockProductsArgs = {
  location?: InputMaybe<StockLocation>;
};

export type QueryOpnameArgs = {
  id: Scalars["ID"]["input"];
};

export type QueryOpnamesArgs = {
  filter?: InputMaybe<OpnameFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryPayablesArgs = {
  filter?: InputMaybe<PayableFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryProductArgs = {
  id: Scalars["ID"]["input"];
};

export type QueryProductsArgs = {
  filter?: InputMaybe<ProductFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryPurchaseArgs = {
  id: Scalars["ID"]["input"];
};

export type QueryPurchasesArgs = {
  filter?: InputMaybe<PurchaseFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryReceivablesArgs = {
  filter?: InputMaybe<ReceivableFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QuerySaleArgs = {
  id: Scalars["ID"]["input"];
};

export type QuerySalesArgs = {
  filter?: InputMaybe<SaleFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QuerySalesReportArgs = {
  groupBy: SalesReportGroupBy;
  range?: InputMaybe<DateRangeInput>;
};

export type QueryShiftArgs = {
  id: Scalars["ID"]["input"];
};

export type QueryShiftsArgs = {
  filter?: InputMaybe<ShiftFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryStockBalancesArgs = {
  filter?: InputMaybe<StockBalanceFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryStockMovementsArgs = {
  filter?: InputMaybe<StockMovementFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryStockSummaryArgs = {
  location?: InputMaybe<StockLocation>;
};

export type QuerySupplierArgs = {
  id: Scalars["ID"]["input"];
};

export type QuerySuppliersArgs = {
  filter?: InputMaybe<SupplierFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryTransferArgs = {
  id: Scalars["ID"]["input"];
};

export type QueryTransfersArgs = {
  filter?: InputMaybe<TransferFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export type QueryUserArgs = {
  id: Scalars["ID"]["input"];
};

export type QueryUsersArgs = {
  filter?: InputMaybe<UserFilter>;
  page?: InputMaybe<PageInput>;
  sort?: InputMaybe<SortInput>;
};

export enum ReceiptPaperSize {
  Mm58 = "MM58",
  Mm80 = "MM80",
}

export type ReceiptSettings = {
  __typename?: "ReceiptSettings";
  autoPrint: Scalars["Boolean"]["output"];
  footerText?: Maybe<Scalars["String"]["output"]>;
  paperSize: ReceiptPaperSize;
  showPrice: Scalars["Boolean"]["output"];
  updatedAt: Scalars["DateTime"]["output"];
};

export type Receivable = {
  __typename?: "Receivable";
  customer: Customer;
  invoiceNo: Scalars["String"]["output"];
  outstanding: Scalars["String"]["output"];
  paid: Scalars["String"]["output"];
  paymentStatus: PaymentStatus;
  sale: Sale;
  totalAmount: Scalars["String"]["output"];
};

export type ReceivableFilter = {
  customerId?: InputMaybe<Scalars["ID"]["input"]>;
  paymentStatus?: InputMaybe<PaymentStatus>;
  search?: InputMaybe<Scalars["String"]["input"]>;
};

export type ReceivablePage = {
  __typename?: "ReceivablePage";
  items: Array<Receivable>;
  pageInfo: PageInfo;
};

export type ReceiveStockInput = {
  clientRequestId: Scalars["ID"]["input"];
  dueDate?: InputMaybe<Scalars["String"]["input"]>;
  items: Array<ReceiveStockItemInput>;
  location?: InputMaybe<StockLocation>;
  notes?: InputMaybe<Scalars["String"]["input"]>;
  supplierId: Scalars["ID"]["input"];
  supplierInvoiceNo?: InputMaybe<Scalars["String"]["input"]>;
};

export type ReceiveStockItemInput = {
  productId: Scalars["ID"]["input"];
  productUnitId: Scalars["ID"]["input"];
  qty: Scalars["String"]["input"];
  unitCost: Scalars["String"]["input"];
};

export type RefreshInput = {
  refreshToken: Scalars["String"]["input"];
};

export type ResetUserPasswordPayload = {
  __typename?: "ResetUserPasswordPayload";
  temporaryPassword: Scalars["String"]["output"];
  user: User;
};

export type RotateDeviceKeyInput = {
  deviceId: Scalars["ID"]["input"];
  keyId: Scalars["String"]["input"];
  publicKey: Scalars["String"]["input"];
};

export type Sale = {
  __typename?: "Sale";
  clientCreatedAt?: Maybe<Scalars["DateTime"]["output"]>;
  clientOrderId?: Maybe<Scalars["ID"]["output"]>;
  clientSeq?: Maybe<Scalars["String"]["output"]>;
  createdAt: Scalars["DateTime"]["output"];
  customer?: Maybe<Customer>;
  device?: Maybe<Device>;
  deviceId?: Maybe<Scalars["ID"]["output"]>;
  discount: Scalars["String"]["output"];
  id: Scalars["ID"]["output"];
  invoiceNo: Scalars["String"]["output"];
  items: Array<SaleItem>;
  outstanding?: Maybe<Scalars["String"]["output"]>;
  paid?: Maybe<Scalars["String"]["output"]>;
  paymentStatus?: Maybe<PaymentStatus>;
  payments: Array<SalePayment>;
  priceVariance: Scalars["String"]["output"];
  receivedAt: Scalars["DateTime"]["output"];
  returns: Array<SaleReturn>;
  settlementMethod: SaleSettlement;
  shift: CashierShift;
  shiftId: Scalars["ID"]["output"];
  signatureVerified: Scalars["Boolean"]["output"];
  source: SaleSource;
  status: SaleStatus;
  subtotal: Scalars["String"]["output"];
  syncBatchId?: Maybe<Scalars["ID"]["output"]>;
  totalAmount: Scalars["String"]["output"];
  updatedAt: Scalars["DateTime"]["output"];
  user: User;
  voidReason?: Maybe<Scalars["String"]["output"]>;
  voidedAt?: Maybe<Scalars["DateTime"]["output"]>;
  voidedBy?: Maybe<User>;
};

export type SaleFilter = {
  customerId?: InputMaybe<Scalars["ID"]["input"]>;
  deviceId?: InputMaybe<Scalars["ID"]["input"]>;
  paymentStatus?: InputMaybe<PaymentStatus>;
  range?: InputMaybe<DateRangeInput>;
  search?: InputMaybe<Scalars["String"]["input"]>;
  settlementMethod?: InputMaybe<SaleSettlement>;
  shiftId?: InputMaybe<Scalars["ID"]["input"]>;
  source?: InputMaybe<SaleSource>;
  status?: InputMaybe<SaleStatus>;
  userId?: InputMaybe<Scalars["ID"]["input"]>;
};

export type SaleItem = {
  __typename?: "SaleItem";
  discount: Scalars["String"]["output"];
  id: Scalars["ID"]["output"];
  product: Product;
  productId: Scalars["ID"]["output"];
  productName: Scalars["String"]["output"];
  productUnitId: Scalars["ID"]["output"];
  qty: Scalars["String"]["output"];
  qtyBase: Scalars["String"]["output"];
  subtotal: Scalars["String"]["output"];
  unit: ProductUnit;
  unitName: Scalars["String"]["output"];
  unitPrice: Scalars["String"]["output"];
};

export type SalePage = {
  __typename?: "SalePage";
  items: Array<Sale>;
  pageInfo: PageInfo;
};

export type SalePayload = {
  __typename?: "SalePayload";
  duplicate: Scalars["Boolean"]["output"];
  sale: Sale;
};

export type SalePayment = {
  __typename?: "SalePayment";
  amount: Scalars["String"]["output"];
  cashReceived: Scalars["String"]["output"];
  change: Scalars["String"]["output"];
  id: Scalars["ID"]["output"];
  method: PaymentMethod;
  paidAt: Scalars["DateTime"]["output"];
  paymentRef?: Maybe<Scalars["String"]["output"]>;
  receivedBy: User;
  shiftId?: Maybe<Scalars["ID"]["output"]>;
};

export type SalePaymentInput = {
  amount: Scalars["String"]["input"];
  cashReceived?: InputMaybe<Scalars["String"]["input"]>;
  method: PaymentMethod;
  paymentRef?: InputMaybe<Scalars["String"]["input"]>;
};

export type SaleReturn = {
  __typename?: "SaleReturn";
  cashRefund: Scalars["String"]["output"];
  clientReturnId?: Maybe<Scalars["String"]["output"]>;
  createdAt: Scalars["DateTime"]["output"];
  createdBy: User;
  id: Scalars["ID"]["output"];
  items: Array<SaleReturnItem>;
  reason: Scalars["String"]["output"];
  refundMethod?: Maybe<PaymentMethod>;
  refundedAt?: Maybe<Scalars["DateTime"]["output"]>;
  returnNo: Scalars["String"]["output"];
  saleId: Scalars["ID"]["output"];
  shiftId?: Maybe<Scalars["ID"]["output"]>;
  totalRefund: Scalars["String"]["output"];
};

export type SaleReturnItem = {
  __typename?: "SaleReturnItem";
  id: Scalars["ID"]["output"];
  qty: Scalars["String"]["output"];
  qtyBase: Scalars["String"]["output"];
  refundAmount: Scalars["String"]["output"];
  saleItem: SaleItem;
  saleItemId: Scalars["ID"]["output"];
};

export enum SaleSettlement {
  Cash = "CASH",
  Debit = "DEBIT",
  Debt = "DEBT",
  Mixed = "MIXED",
  Qris = "QRIS",
  Transfer = "TRANSFER",
}

export enum SaleSource {
  Grace = "GRACE",
  Offline = "OFFLINE",
  Online = "ONLINE",
}

export enum SaleStatus {
  Completed = "COMPLETED",
  Voided = "VOIDED",
}

export type SalesReport = {
  __typename?: "SalesReport";
  cogsTotal: Scalars["String"]["output"];
  discountTotal: Scalars["String"]["output"];
  generatedAt: Scalars["DateTime"]["output"];
  grossProfitTotal: Scalars["String"]["output"];
  returnsTotal: Scalars["String"]["output"];
  rows: Array<SalesReportRow>;
  saleCount: Scalars["Int"]["output"];
  salesTotal: Scalars["String"]["output"];
};

export enum SalesReportGroupBy {
  Cashier = "CASHIER",
  Day = "DAY",
  Product = "PRODUCT",
}

export type SalesReportRow = {
  __typename?: "SalesReportRow";
  cogs: Scalars["String"]["output"];
  discount: Scalars["String"]["output"];
  grossProfit: Scalars["String"]["output"];
  groupKey: Scalars["String"]["output"];
  groupLabel: Scalars["String"]["output"];
  qtyBase: Scalars["String"]["output"];
  returns: Scalars["String"]["output"];
  saleCount: Scalars["Int"]["output"];
  sales: Scalars["String"]["output"];
};

export type SalesSeriesPoint = {
  __typename?: "SalesSeriesPoint";
  date: Scalars["String"]["output"];
  saleCount: Scalars["Int"]["output"];
  total: Scalars["String"]["output"];
};

export type Session = {
  __typename?: "Session";
  createdAt: Scalars["DateTime"]["output"];
  expiresAt: Scalars["DateTime"]["output"];
  id: Scalars["ID"]["output"];
  ip?: Maybe<Scalars["String"]["output"]>;
  lastSeenAt?: Maybe<Scalars["DateTime"]["output"]>;
  revokedAt?: Maybe<Scalars["DateTime"]["output"]>;
  user: User;
  userAgent?: Maybe<Scalars["String"]["output"]>;
};

export type ShiftFilter = {
  deviceId?: InputMaybe<Scalars["ID"]["input"]>;
  range?: InputMaybe<DateRangeInput>;
  source?: InputMaybe<ShiftSource>;
  status?: InputMaybe<ShiftStatus>;
  userId?: InputMaybe<Scalars["ID"]["input"]>;
};

export type ShiftPage = {
  __typename?: "ShiftPage";
  items: Array<CashierShift>;
  pageInfo: PageInfo;
};

export enum ShiftSource {
  Offline = "OFFLINE",
  Online = "ONLINE",
}

export enum ShiftStatus {
  Closed = "CLOSED",
  Open = "OPEN",
}

export enum SortDirection {
  Asc = "ASC",
  Desc = "DESC",
}

export type SortInput = {
  direction: SortDirection;
  field: Scalars["String"]["input"];
};

export type StockBalance = {
  __typename?: "StockBalance";
  isNegative: Scalars["Boolean"]["output"];
  location: StockLocation;
  minQty?: Maybe<Scalars["String"]["output"]>;
  product: Product;
  productId: Scalars["ID"]["output"];
  qty: Scalars["String"]["output"];
  status: StockStatus;
};

export type StockBalanceFilter = {
  belowMinimum?: InputMaybe<Scalars["Boolean"]["input"]>;
  location?: InputMaybe<StockLocation>;
  productId?: InputMaybe<Scalars["ID"]["input"]>;
  search?: InputMaybe<Scalars["String"]["input"]>;
  status?: InputMaybe<StockStatus>;
};

export type StockBalancePage = {
  __typename?: "StockBalancePage";
  items: Array<StockBalance>;
  pageInfo: PageInfo;
};

export enum StockLocation {
  Store = "STORE",
  Warehouse = "WAREHOUSE",
}

export type StockLocationSummary = {
  __typename?: "StockLocationSummary";
  location: StockLocation;
  totalQty: Scalars["String"]["output"];
  value?: Maybe<Scalars["String"]["output"]>;
};

export type StockMovement = {
  __typename?: "StockMovement";
  createdAt: Scalars["DateTime"]["output"];
  createdBy: User;
  flagReason?: Maybe<Scalars["String"]["output"]>;
  flagged: Scalars["Boolean"]["output"];
  id: Scalars["ID"]["output"];
  location: StockLocation;
  movementType: StockMovementType;
  notes?: Maybe<Scalars["String"]["output"]>;
  product: Product;
  productId: Scalars["ID"]["output"];
  qtyChange: Scalars["String"]["output"];
  referenceId?: Maybe<Scalars["ID"]["output"]>;
  referenceType: MovementReferenceType;
};

export type StockMovementFilter = {
  flagged?: InputMaybe<Scalars["Boolean"]["input"]>;
  location?: InputMaybe<StockLocation>;
  movementType?: InputMaybe<StockMovementType>;
  productId?: InputMaybe<Scalars["ID"]["input"]>;
  range?: InputMaybe<DateRangeInput>;
  referenceType?: InputMaybe<MovementReferenceType>;
};

export type StockMovementPage = {
  __typename?: "StockMovementPage";
  items: Array<StockMovement>;
  pageInfo: PageInfo;
};

export enum StockMovementType {
  Adjustment = "ADJUSTMENT",
  Opname = "OPNAME",
  Purchase = "PURCHASE",
  PurchaseCancel = "PURCHASE_CANCEL",
  Return = "RETURN",
  Sale = "SALE",
  SaleVoid = "SALE_VOID",
  TransferIn = "TRANSFER_IN",
  TransferOut = "TRANSFER_OUT",
}

export type StockOpname = {
  __typename?: "StockOpname";
  createdAt: Scalars["DateTime"]["output"];
  createdBy: User;
  id: Scalars["ID"]["output"];
  items: Array<StockOpnameItem>;
  location: StockLocation;
  opnameNo: Scalars["String"]["output"];
  reason?: Maybe<Scalars["String"]["output"]>;
  reviewedAt?: Maybe<Scalars["DateTime"]["output"]>;
  reviewedBy?: Maybe<User>;
  status: OpnameStatus;
  submittedAt?: Maybe<Scalars["DateTime"]["output"]>;
  updatedAt: Scalars["DateTime"]["output"];
};

export type StockOpnameItem = {
  __typename?: "StockOpnameItem";
  diffQty: Scalars["String"]["output"];
  id: Scalars["ID"]["output"];
  physicalQty: Scalars["String"]["output"];
  product: Product;
  productId: Scalars["ID"]["output"];
  systemQty: Scalars["String"]["output"];
};

export type StockPayload = {
  __typename?: "StockPayload";
  movements: Array<StockMovement>;
  opname?: Maybe<StockOpname>;
  purchase?: Maybe<Purchase>;
};

export enum StockStatus {
  Low = "LOW",
  Ok = "OK",
  Out = "OUT",
}

export type StockStatusCounts = {
  __typename?: "StockStatusCounts";
  low: Scalars["Int"]["output"];
  ok: Scalars["Int"]["output"];
  out: Scalars["Int"]["output"];
};

export type StockSummary = {
  __typename?: "StockSummary";
  asOf: Scalars["DateTime"]["output"];
  byLocation: Array<StockLocationSummary>;
  lowCount: Scalars["Int"]["output"];
  negativeCount: Scalars["Int"]["output"];
  okCount: Scalars["Int"]["output"];
  outCount: Scalars["Int"]["output"];
  totalValue?: Maybe<Scalars["String"]["output"]>;
};

export type StockThresholdInput = {
  location: StockLocation;
  minQty: Scalars["String"]["input"];
};

export type StockTransfer = {
  __typename?: "StockTransfer";
  cancelledAt?: Maybe<Scalars["DateTime"]["output"]>;
  cancelledBy?: Maybe<User>;
  completedAt?: Maybe<Scalars["DateTime"]["output"]>;
  createdAt: Scalars["DateTime"]["output"];
  createdBy: User;
  fromLocation: StockLocation;
  id: Scalars["ID"]["output"];
  items: Array<StockTransferItem>;
  reviewedAt?: Maybe<Scalars["DateTime"]["output"]>;
  reviewedBy?: Maybe<User>;
  status: TransferStatus;
  toLocation: StockLocation;
  transferNo: Scalars["String"]["output"];
  updatedAt: Scalars["DateTime"]["output"];
};

export type StockTransferItem = {
  __typename?: "StockTransferItem";
  id: Scalars["ID"]["output"];
  product: Product;
  productId: Scalars["ID"]["output"];
  productUnitId: Scalars["ID"]["output"];
  qty: Scalars["String"]["output"];
  qtyBase: Scalars["String"]["output"];
  unit: ProductUnit;
};

export type StoreSettings = {
  __typename?: "StoreSettings";
  address?: Maybe<Scalars["String"]["output"]>;
  city?: Maybe<Scalars["String"]["output"]>;
  defaultLocation: StockLocation;
  lowStockGuidance?: Maybe<Scalars["String"]["output"]>;
  npwp?: Maybe<Scalars["String"]["output"]>;
  phone?: Maybe<Scalars["String"]["output"]>;
  storeName: Scalars["String"]["output"];
  tagline?: Maybe<Scalars["String"]["output"]>;
  updatedAt: Scalars["DateTime"]["output"];
};

export type Supplier = {
  __typename?: "Supplier";
  address?: Maybe<Scalars["String"]["output"]>;
  createdAt: Scalars["DateTime"]["output"];
  id: Scalars["ID"]["output"];
  isActive: Scalars["Boolean"]["output"];
  name: Scalars["String"]["output"];
  notes?: Maybe<Scalars["String"]["output"]>;
  phone?: Maybe<Scalars["String"]["output"]>;
  updatedAt: Scalars["DateTime"]["output"];
};

export type SupplierFilter = {
  isActive?: InputMaybe<Scalars["Boolean"]["input"]>;
  search?: InputMaybe<Scalars["String"]["input"]>;
};

export type SupplierInput = {
  address?: InputMaybe<Scalars["String"]["input"]>;
  clientRequestId?: InputMaybe<Scalars["ID"]["input"]>;
  name: Scalars["String"]["input"];
  notes?: InputMaybe<Scalars["String"]["input"]>;
  phone?: InputMaybe<Scalars["String"]["input"]>;
};

export type SupplierPage = {
  __typename?: "SupplierPage";
  items: Array<Supplier>;
  pageInfo: PageInfo;
};

export type SyncBatch = {
  __typename?: "SyncBatch";
  acceptedCount: Scalars["Int"]["output"];
  batchHash: Scalars["String"]["output"];
  clientBatchId: Scalars["ID"]["output"];
  deviceId: Scalars["ID"]["output"];
  flaggedCount: Scalars["Int"]["output"];
  id: Scalars["ID"]["output"];
  receivedAt: Scalars["DateTime"]["output"];
  rejectedCount: Scalars["Int"]["output"];
};

export type SyncItemResult = {
  __typename?: "SyncItemResult";
  clientId: Scalars["ID"]["output"];
  code?: Maybe<Scalars["String"]["output"]>;
  message?: Maybe<Scalars["String"]["output"]>;
  serverId?: Maybe<Scalars["ID"]["output"]>;
  status: SyncItemStatus;
};

export enum SyncItemStatus {
  Accepted = "ACCEPTED",
  Duplicate = "DUPLICATE",
  Flagged = "FLAGGED",
  Rejected = "REJECTED",
}

export type SyncOfflineBatchInput = {
  batchHash: Scalars["String"]["input"];
  clientBatchId: Scalars["ID"]["input"];
  orders: Array<SyncOrderInput>;
  shifts: Array<SyncShiftInput>;
};

export type SyncOfflineBatchPayload = {
  __typename?: "SyncOfflineBatchPayload";
  batchId: Scalars["ID"]["output"];
  orders: Array<SyncItemResult>;
  shifts: Array<SyncItemResult>;
};

export type SyncOrderInput = {
  clientCreatedAt: Scalars["DateTime"]["input"];
  clientOrderId: Scalars["ID"]["input"];
  clientSeq: Scalars["String"]["input"];
  customerId?: InputMaybe<Scalars["ID"]["input"]>;
  items: Array<SyncOrderItemInput>;
  payments: Array<SalePaymentInput>;
  shiftId: Scalars["ID"]["input"];
  signature: Scalars["String"]["input"];
};

export type SyncOrderItemInput = {
  productId: Scalars["ID"]["input"];
  productUnitId: Scalars["ID"]["input"];
  qty: Scalars["String"]["input"];
  unitPrice: Scalars["String"]["input"];
};

export type SyncShiftInput = {
  actualCash?: InputMaybe<Scalars["String"]["input"]>;
  closedAtClient?: InputMaybe<Scalars["DateTime"]["input"]>;
  expectedCash?: InputMaybe<Scalars["String"]["input"]>;
  id: Scalars["ID"]["input"];
  openedAtClient: Scalars["DateTime"]["input"];
  openingCash: Scalars["String"]["input"];
  userId: Scalars["ID"]["input"];
};

export type SyncStatus = {
  __typename?: "SyncStatus";
  deviceStatus?: Maybe<DeviceStatus>;
  graceUntil?: Maybe<Scalars["DateTime"]["output"]>;
  lastBatch?: Maybe<SyncBatch>;
  lastSyncAt?: Maybe<Scalars["DateTime"]["output"]>;
  offlineExpiresAt?: Maybe<Scalars["DateTime"]["output"]>;
  serverTime: Scalars["DateTime"]["output"];
};

export type TransferFilter = {
  location?: InputMaybe<StockLocation>;
  range?: InputMaybe<DateRangeInput>;
  search?: InputMaybe<Scalars["String"]["input"]>;
  status?: InputMaybe<TransferStatus>;
};

export type TransferItemInput = {
  productId: Scalars["ID"]["input"];
  productUnitId: Scalars["ID"]["input"];
  qty: Scalars["String"]["input"];
};

export type TransferPage = {
  __typename?: "TransferPage";
  items: Array<StockTransfer>;
  pageInfo: PageInfo;
};

export enum TransferStatus {
  Cancelled = "CANCELLED",
  Completed = "COMPLETED",
  Pending = "PENDING",
}

export type UpdateOpnameInput = {
  items: Array<OpnameItemInput>;
};

export type UpdateProductInput = {
  baseUnit?: InputMaybe<Scalars["String"]["input"]>;
  categoryId?: InputMaybe<Scalars["ID"]["input"]>;
  name?: InputMaybe<Scalars["String"]["input"]>;
  thresholds?: InputMaybe<Array<StockThresholdInput>>;
  units?: InputMaybe<Array<ProductUnitInput>>;
};

export type UpdateReceiptSettingsInput = {
  autoPrint?: InputMaybe<Scalars["Boolean"]["input"]>;
  footerText?: InputMaybe<Scalars["String"]["input"]>;
  paperSize?: InputMaybe<ReceiptPaperSize>;
  showPrice?: InputMaybe<Scalars["Boolean"]["input"]>;
};

export type UpdateStoreSettingsInput = {
  address?: InputMaybe<Scalars["String"]["input"]>;
  city?: InputMaybe<Scalars["String"]["input"]>;
  defaultLocation?: InputMaybe<StockLocation>;
  lowStockGuidance?: InputMaybe<Scalars["String"]["input"]>;
  npwp?: InputMaybe<Scalars["String"]["input"]>;
  phone?: InputMaybe<Scalars["String"]["input"]>;
  storeName?: InputMaybe<Scalars["String"]["input"]>;
  tagline?: InputMaybe<Scalars["String"]["input"]>;
};

export type UpdateUserInput = {
  name?: InputMaybe<Scalars["String"]["input"]>;
  role?: InputMaybe<UserRole>;
};

export type UpgradeOfflineSessionInput = {
  password: Scalars["String"]["input"];
  username: Scalars["String"]["input"];
};

export type User = {
  __typename?: "User";
  createdAt: Scalars["DateTime"]["output"];
  id: Scalars["ID"]["output"];
  isActive: Scalars["Boolean"]["output"];
  lastLoginAt?: Maybe<Scalars["DateTime"]["output"]>;
  name: Scalars["String"]["output"];
  passwordChangedAt: Scalars["DateTime"]["output"];
  role: UserRole;
  updatedAt: Scalars["DateTime"]["output"];
  username: Scalars["String"]["output"];
};

export type UserFilter = {
  isActive?: InputMaybe<Scalars["Boolean"]["input"]>;
  role?: InputMaybe<UserRole>;
  search?: InputMaybe<Scalars["String"]["input"]>;
};

export type UserPage = {
  __typename?: "UserPage";
  items: Array<User>;
  pageInfo: PageInfo;
};

export enum UserRole {
  Admin = "ADMIN",
  Cashier = "CASHIER",
  Owner = "OWNER",
  Warehouse = "WAREHOUSE",
}
