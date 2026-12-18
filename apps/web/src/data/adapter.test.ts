import { describe, expect, it } from "vitest";

import { moneySum } from "../lib/decimal";
import {
  mapAuditEvent,
  mapCashFlow,
  mapCustomer,
  mapDashboardSummary,
  mapDevice,
  mapFinanceReport,
  mapInventoryReport,
  mapMovement,
  mapOpname,
  mapPayable,
  mapProducts,
  mapPurchase,
  mapReceiptSettings,
  mapReceivable,
  mapRecentSale,
  mapSale,
  mapSalesReport,
  mapSession,
  mapStoreSettings,
  mapSuppliersWithPayables,
  mapTransfer,
  mapUser,
} from "./adapter";
import type {
  WebAuditEventsQuery,
  WebCashFlowsQuery,
  WebCustomersQuery,
  WebDashboardSummaryQuery,
  WebDevicesQuery,
  WebFinanceReportQuery,
  WebInventoryReportQuery,
  WebOpnamesQuery,
  WebPayablesQuery,
  WebProductsQuery,
  WebPurchasesQuery,
  WebReceiptSettingsQuery,
  WebReceivablesQuery,
  WebSalesQuery,
  WebSalesReportQuery,
  WebSessionsQuery,
  WebStockBalancesQuery,
  WebStockMovementsQuery,
  WebStoreSettingsQuery,
  WebSuppliersQuery,
  WebTransfersQuery,
  WebUsersQuery,
} from "./gql/graphql";

const productNode = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "prd-1",
    sku: "SKU-1",
    name: "Beras",
    isActive: true,
    categoryId: "cat-1",
    baseUnit: "Kilogram",
    avgCost: "12000.00",
    category: { id: "cat-1", name: "Sembako" },
    thresholds: [
      { location: "WAREHOUSE", minQty: "10.000" },
      { location: "STORE", minQty: "4.000" },
    ],
    units: [
      {
        id: "unit-base",
        productId: "prd-1",
        unitName: "Kilogram",
        conversionQty: "1.000",
        sellingPrice: "15000.00",
        barcode: "8990001",
      },
      {
        id: "unit-sack",
        productId: "prd-1",
        unitName: "Karung",
        conversionQty: "5.000",
        sellingPrice: "70000.00",
        barcode: "8990002",
      },
    ],
    ...overrides,
  }) as unknown as WebProductsQuery["products"]["items"][number];

const balanceNode = (overrides: Record<string, unknown> = {}) =>
  ({
    productId: "prd-1",
    location: "WAREHOUSE",
    qty: "12.500",
    minQty: "10.000",
    status: "OK",
    isNegative: false,
    product: { id: "prd-1", name: "Beras", sku: "SKU-1" },
    ...overrides,
  }) as unknown as WebStockBalancesQuery["stockBalances"]["items"][number];

const saleItem = (overrides: Record<string, unknown> = {}) => ({
  id: "si-1",
  productId: "prd-1",
  productName: "Beras",
  productUnitId: "unit-base",
  qty: "1.500",
  qtyBase: "1.500",
  unitName: "Kilogram",
  unitPrice: "15000.00",
  discount: "0.00",
  subtotal: "22500.00",
  ...overrides,
});

const saleNode = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "sale-1",
    invoiceNo: "INV-1",
    createdAt: "2026-12-08T01:00:00Z",
    status: "COMPLETED",
    settlementMethod: "CASH",
    paymentStatus: "PAID",
    subtotal: "22500.00",
    discount: "0.00",
    totalAmount: "22500.00",
    paid: "22500.00",
    outstanding: "0.00",
    user: { id: "usr-1", name: "Kasir" },
    device: { id: "dev-1", name: "POS-1" },
    items: [saleItem()],
    returns: [],
    payments: [
      {
        id: "pay-1",
        method: "CASH",
        amount: "22500.00",
        cashReceived: "30000.00",
        change: "7500.00",
      },
    ],
    ...overrides,
  }) as unknown as WebSalesQuery["sales"]["items"][number];

describe("product adapter", () => {
  it("selects the conversionQty=1 base unit for price and barcode", () => {
    const product = mapProducts(
      [
        productNode({
          units: [
            {
              id: "unit-pcs",
              productId: "prd-1",
              unitName: "Pcs",
              conversionQty: "1.000",
              sellingPrice: "500.00",
              barcode: "PCS-1",
            },
            {
              id: "unit-box",
              productId: "prd-1",
              unitName: "Karton",
              conversionQty: "1000.000",
              sellingPrice: "500000.00",
              barcode: "BOX-1",
            },
          ],
        }),
      ],
      [],
    )[0]!;

    expect(product.price).toBe(500);
    expect(product.barcode).toBe("PCS-1");
  });

  it("uses the base unit barcode/price, per-location stock, thresholds, and server status", () => {
    const [product] = mapProducts(
      [productNode()],
      [
        balanceNode(),
        balanceNode({
          location: "STORE",
          qty: "3.000",
          minQty: "4.000",
          status: "LOW",
        }),
      ],
    );

    expect(product).toMatchObject({
      barcode: "8990001",
      price: 15000,
      unit: "Kilogram",
      cost: 12000,
      warehouseStock: 12.5,
      storeStock: 3,
      minStock: 10,
      minStoreStock: 4,
      status: "MENIPIS",
      category: "Sembako",
      brand: "",
      color: "",
    });
    expect(product?.units?.[1]).toMatchObject({
      name: "Karung",
      conversionQty: 5,
    });
  });

  it("keeps a null minQty null and uses the server status", () => {
    const [product] = mapProducts(
      [productNode({ thresholds: [] })],
      [balanceNode({ minQty: null, status: "LOW" })],
    );

    expect(product?.minStock).toBeNull();
    expect(product?.minStoreStock).toBeNull();
    expect(product?.status).toBe("MENIPIS");
  });

  it("maps null cost to null and OUT status without recomputing thresholds", () => {
    const [product] = mapProducts(
      [productNode({ avgCost: null })],
      [balanceNode({ qty: "0.000", status: "OUT" })],
    );

    expect(product?.cost).toBeNull();
    expect(product?.status).toBe("HABIS");
  });

  it("marks the base unit and stock presence with decimal comparisons", () => {
    const [product] = mapProducts(
      [productNode()],
      [balanceNode(), balanceNode({ location: "STORE", qty: "0.000" })],
    );

    expect(
      product?.units?.find((unit) => unit.id === "unit-base")?.isBase,
    ).toBe(true);
    expect(
      product?.units?.find((unit) => unit.id === "unit-sack")?.isBase,
    ).toBe(false);
    expect(product?.hasWarehouseStock).toBe(true);
    expect(product?.hasStoreStock).toBe(false);
  });
});

describe("sale adapter", () => {
  it("keeps VOIDED and derives RETURNED/PARTIAL_RETURN from scaled quantities", () => {
    expect(mapSale(saleNode({ status: "VOIDED" })).status).toBe("VOIDED");

    const fullyReturned = saleNode({
      returns: [
        {
          id: "ret-1",
          returnNo: "RET-1",
          totalRefund: "22500.00",
          items: [
            {
              id: "ri-1",
              saleItemId: "si-1",
              qty: "1.500",
              qtyBase: "1.500",
              refundAmount: "22500.00",
            },
          ],
        },
      ],
    });
    expect(mapSale(fullyReturned).status).toBe("RETURNED");

    const partial = saleNode({
      returns: [
        {
          id: "ret-1",
          returnNo: "RET-1",
          totalRefund: "7500.00",
          items: [
            {
              id: "ri-1",
              saleItemId: "si-1",
              qty: "0.500",
              qtyBase: "0.500",
              refundAmount: "7500.00",
            },
          ],
        },
      ],
    });
    const sale = mapSale(partial);
    expect(sale.status).toBe("PARTIAL_RETURN");
    expect(sale.items[0]?.returned).toBe(0.5);
    expect(sale.items[0]?.remainingQuantity).toBe(1);
    expect(sale.items[0]?.subtotal).toBe(22500);
    expect(sale.items[0]?.remainingSubtotal).toBe(15000);
    expect(sale.totals?.grandTotal).toBe(22500);
  });

  it("maps settlement DEBT/MIXED and never uses paymentStatus as return status", () => {
    expect(mapSale(saleNode({ settlementMethod: "DEBT" })).method).toBe(
      "HUTANG",
    );
    expect(mapSale(saleNode({ settlementMethod: "MIXED" })).method).toBe(
      "CAMPURAN",
    );
    expect(
      mapSale(saleNode({ paymentStatus: "UNPAID", status: "COMPLETED" }))
        .status,
    ).toBe("COMPLETED");
  });

  it("uses payment amounts for paid and keeps cash tendered separate", () => {
    const sale = mapSale(saleNode());

    expect(sale.received).toBe(22500);
    expect(sale.cashTendered).toBe(30000);
  });

  it("keeps nullable paid and derives net total from server returns", () => {
    const sale = mapSale(
      saleNode({
        paid: null,
        returns: [
          {
            id: "ret-1",
            returnNo: "RET-1",
            totalRefund: "7500.00",
            items: [
              {
                id: "ri-1",
                saleItemId: "si-1",
                qty: "0.500",
                qtyBase: "0.500",
                refundAmount: "7500.00",
              },
            ],
          },
        ],
      }),
    );

    expect(sale.paid).toBeNull();
    expect(sale.netTotal).toBe(15000);
    expect(sale.totalRefund).toBe(7500);
  });
});

describe("document adapters", () => {
  it("maps locations, transfer reviewer, and opname draft/PENDING_REVIEW states", () => {
    const transfer = mapTransfer({
      id: "trf-1",
      transferNo: "MUT-1",
      fromLocation: "WAREHOUSE",
      toLocation: "STORE",
      status: "COMPLETED",
      createdAt: "2026-12-08T01:00:00Z",
      completedAt: "2026-12-08T02:00:00Z",
      createdBy: { id: "usr-1", name: "Gudang" },
      reviewedBy: { id: "usr-2", name: "Admin" },
      items: [
        {
          id: "tri-1",
          productId: "prd-1",
          productUnitId: "unit-base",
          qty: "2.000",
          qtyBase: "2.000",
          product: { id: "prd-1", name: "Beras" },
          unit: { id: "unit-base", unitName: "Kilogram" },
        },
      ],
    } as unknown as WebTransfersQuery["transfers"]["items"][number]);

    expect(transfer).toMatchObject({
      from: "WH-BACK",
      to: "STORE-FRONT",
      approvedBy: "Admin",
      itemCount: 1,
    });

    const opname = (status: string, submittedAt: string | null) =>
      mapOpname({
        id: "opn-1",
        opnameNo: "OPN-1",
        location: "STORE",
        status,
        createdAt: "2026-12-08T01:00:00Z",
        submittedAt,
        createdBy: { id: "usr-1", name: "Gudang" },
        reviewedBy: null,
        items: [
          {
            id: "opi-1",
            productId: "prd-1",
            physicalQty: "9.000",
            systemQty: "10.000",
            diffQty: "-1.000",
            product: { id: "prd-1", name: "Beras" },
          },
        ],
      } as unknown as WebOpnamesQuery["opnames"]["items"][number]);

    expect(opname("PENDING", "2026-12-08T02:00:00Z").status).toBe(
      "PENDING_REVIEW",
    );
    expect(opname("PENDING", null).status).toBe("DRAFT");
    expect(opname("APPROVED", null).status).toBe("APPROVED");
    expect(opname("REJECTED", null).status).toBe("REJECTED");
  });

  it("maps purchases OPEN->RECEIVED and CANCELLED without ORDERED", () => {
    const purchase = (status: string) =>
      mapPurchase({
        id: "pur-1",
        purchaseNo: "PB-1",
        supplierId: "sup-1",
        supplierName: "PT Sumber",
        supplierInvoiceNo: "INV-1",
        dueDate: "2026-12-10",
        receivedAt: "2026-12-08T01:00:00Z",
        createdAt: "2026-12-08T01:00:00Z",
        status,
        paymentStatus: "PARTIAL",
        totalAmount: "100000.00",
        paid: "25000.00",
        outstanding: "75000.00",
        items: [],
      } as unknown as WebPurchasesQuery["purchases"]["items"][number]);

    expect(purchase("OPEN").status).toBe("RECEIVED");
    expect(purchase("CANCELLED").status).toBe("CANCELLED");
    expect(purchase("OPEN").payStatus).toBe("PARTIAL");
  });

  it("uses purchase.id and sale.id for payables/receivables and maps missing due", () => {
    const payable = mapPayable({
      purchaseNo: "PB-1",
      supplierInvoiceNo: "INV-1",
      dueDate: null,
      totalAmount: "100000.00",
      paid: "0.00",
      outstanding: "100000.00",
      paymentStatus: "UNPAID",
      purchase: { id: "pur-1", purchaseNo: "PB-1" },
      supplier: { id: "sup-1", name: "PT Sumber" },
    } as unknown as WebPayablesQuery["payables"]["items"][number]);
    expect(payable).toMatchObject({
      id: "pur-1",
      due: "",
      outstanding: 100000,
    });

    const receivable = mapReceivable({
      invoiceNo: "INV-1",
      totalAmount: "50000.00",
      paid: "10000.00",
      outstanding: "40000.00",
      paymentStatus: "PARTIAL",
      customer: { id: "cus-1", name: "Pelanggan" },
      sale: { id: "sale-1", invoiceNo: "INV-1" },
    } as unknown as WebReceivablesQuery["receivables"]["items"][number]);
    expect(receivable).toMatchObject({
      id: "sale-1",
      due: "",
      outstanding: 40000,
    });
  });

  it("maps movements with a neutral reference when no human document number exists", () => {
    const movement = mapMovement({
      id: "mov-1",
      createdAt: "2026-12-08T01:00:00Z",
      productId: "prd-1",
      location: "STORE",
      movementType: "SALE",
      qtyChange: "-1.500",
      referenceId: null,
      referenceType: "SALE",
      notes: null,
      product: { id: "prd-1", name: "Beras", sku: "SKU-1" },
      createdBy: { id: "usr-1", name: "Kasir" },
    } as unknown as WebStockMovementsQuery["stockMovements"]["items"][number]);

    expect(movement).toMatchObject({
      location: "STORE-FRONT",
      quantity: -1.5,
      reference: "",
      note: "",
    });
  });
});

describe("finance and settings adapters", () => {
  it("maps cash-flow enums and ignores free text outside notes", () => {
    const flow = mapCashFlow({
      id: "cf-1",
      createdAt: "2026-12-08T01:00:00Z",
      type: "OUT",
      category: "DEBT_PAYMENT",
      amount: "25000.00",
      paymentMethod: "TRANSFER",
      referenceType: "PURCHASE_PAYMENT",
      referenceId: "pur-1",
      source: "AUTO",
      notes: "free text",
      createdBy: { id: "usr-1", name: "Admin" },
    } as unknown as WebCashFlowsQuery["cashFlows"]["items"][number]);

    expect(flow).toMatchObject({
      category: "Pembayaran hutang",
      method: "TRANSFER",
      reference: "pur-1",
    });
  });

  it("uses manual cash-flow notes as the visible reference after reload", () => {
    const flow = mapCashFlow({
      id: "cf-manual",
      createdAt: "2026-12-08T01:00:00Z",
      type: "OUT",
      category: "OTHER",
      amount: "10000.00",
      paymentMethod: "CASH",
      referenceType: "MANUAL",
      referenceId: null,
      source: "MANUAL",
      notes: "REF-MANUAL-01",
      createdBy: { id: "usr-1", name: "Admin" },
    } as unknown as WebCashFlowsQuery["cashFlows"]["items"][number]);

    expect(flow.reference).toBe("REF-MANUAL-01");
  });

  it("maps store npwp/taxId, stock guidance and receipt footer/paper size", () => {
    const storeNode = {
      storeName: "TOKO JOJO",
      tagline: null,
      address: null,
      city: null,
      phone: null,
      npwp: "12.345",
      defaultLocation: "STORE",
      lowStockGuidance: "Segera restok.",
      updatedAt: "2026-12-08T01:00:00Z",
    };
    const store = mapStoreSettings(
      storeNode as unknown as WebStoreSettingsQuery["storeSettings"],
    );

    expect(store).toMatchObject({
      name: "TOKO JOJO",
      taxId: "12.345",
      defaultLocation: "STORE-FRONT",
      receiptSize: "",
      lowStockGuidance: "Segera restok.",
    });

    const blank = mapStoreSettings({
      ...storeNode,
      lowStockGuidance: null,
    } as unknown as WebStoreSettingsQuery["storeSettings"]);
    expect(blank.lowStockGuidance).toBe("");

    const receipt = mapReceiptSettings({
      paperSize: "MM80",
      showPrice: true,
      footerText: "Terima kasih",
      autoPrint: false,
      updatedAt: "2026-12-08T01:00:00Z",
    } as unknown as WebReceiptSettingsQuery["receiptSettings"]);
    expect(receipt).toMatchObject({
      paperSize: "80mm",
      footer: "Terima kasih",
    });
  });
});

describe("identity and administration adapters", () => {
  it("maps devices ACTIVE->APPROVED and TAURI->POS", () => {
    const device = mapDevice({
      id: "dev-1",
      name: "Kasir 1",
      platform: "TAURI",
      status: "ACTIVE",
      lastSeenAt: null,
      createdAt: "2026-12-08T01:00:00Z",
    } as unknown as WebDevicesQuery["devices"]["items"][number]);
    expect(device).toMatchObject({ platform: "POS", status: "APPROVED" });
  });

  it("maps sessions with no server current flag/device name", () => {
    const session = mapSession({
      id: "ses-1",
      createdAt: "2026-12-08T01:00:00Z",
      lastSeenAt: null,
      expiresAt: "2026-12-08T02:00:00Z",
      revokedAt: null,
      userAgent: "Mozilla",
      ip: "127.0.0.1",
      user: { id: "usr-1", name: "Owner" },
    } as unknown as WebSessionsQuery["sessions"][number]);
    expect(session).toMatchObject({ device: "", current: null });
  });

  it("maps users/audit with neutral missing email/phone and actor metadata", () => {
    const user = mapUser({
      id: "usr-1",
      name: "Kasir",
      username: "kasir",
      role: "CASHIER",
      isActive: true,
      lastLoginAt: null,
      createdAt: "2026-12-08T01:00:00Z",
    } as unknown as WebUsersQuery["users"]["items"][number]);
    expect(user).toMatchObject({ email: "", phone: "", lastLogin: "" });

    const audit = mapAuditEvent({
      id: "aud-1",
      createdAt: "2026-12-08T01:00:00Z",
      eventType: "LOGIN",
      entityType: "USER",
      entityId: "usr-1",
      metadata: '{"ok":true}',
      deviceId: null,
      actor: { id: "usr-1", name: "Owner", role: "OWNER" },
    } as unknown as WebAuditEventsQuery["auditEvents"]["items"][number]);
    expect(audit).toMatchObject({
      actor: "Owner",
      role: "OWNER",
      event: "LOGIN",
      entity: "USER",
      summary: '{"ok":true}',
    });
  });

  it("maps customers and suppliers, summing payables for display only", () => {
    const customer = mapCustomer({
      id: "cus-1",
      name: "Pelanggan",
      phone: null,
      address: null,
      notes: null,
      isActive: true,
      outstandingReceivable: "15000.00",
    } as unknown as WebCustomersQuery["customers"]["items"][number]);
    expect(customer).toMatchObject({ phone: "", outstanding: 15000 });

    const supplier = mapSuppliersWithPayables(
      [
        {
          id: "sup-1",
          name: "PT Sumber",
          phone: null,
          address: null,
          notes: null,
          isActive: true,
        },
      ] as unknown as WebSuppliersQuery["suppliers"]["items"],
      [
        {
          purchaseNo: "PB-1",
          supplierInvoiceNo: "INV-1",
          dueDate: null,
          totalAmount: "100000.00",
          paid: "50000.00",
          outstanding: "50000.00",
          paymentStatus: "PARTIAL",
          purchase: { id: "pur-1", purchaseNo: "PB-1" },
          supplier: { id: "sup-1", name: "PT Sumber" },
        },
      ] as unknown as WebPayablesQuery["payables"]["items"],
    )[0];

    expect(supplier).toMatchObject({
      notes: "",
      payable: 50000,
    });
  });
});

describe("dashboard and report adapters", () => {
  it("maps dashboard totals, series, status counts, and recent sales", () => {
    const dashboard = mapDashboardSummary({
      asOf: "2026-12-08T01:00:00Z",
      salesTotal: "22500.00",
      cogsTotal: null,
      grossProfit: null,
      marginPercent: null,
      salesSeries: [{ date: "2026-12-08", total: "22500.00", saleCount: 1 }],
      stockStatus: { ok: 1, low: 2, out: 3 },
      lowStock: [
        {
          productId: "prd-1",
          location: "WAREHOUSE",
          qty: "0.000",
          minQty: "10.000",
          status: "OUT",
          product: productNode({ avgCost: null }),
        },
      ],
      recentSales: [
        {
          id: "sale-1",
          invoiceNo: "INV-1",
          createdAt: "2026-12-08T01:00:00Z",
          status: "COMPLETED",
          settlementMethod: "CASH",
          paymentStatus: "PAID",
          subtotal: "22500.00",
          discount: "0.00",
          totalAmount: "22500.00",
          paid: "22500.00",
          outstanding: "0.00",
          user: { id: "usr-1", name: "Kasir" },
          device: null,
          items: [saleItem()],
          returns: [],
          payments: [],
        },
      ],
    } as unknown as WebDashboardSummaryQuery["dashboardSummary"]);

    expect(dashboard).toMatchObject({
      salesTotal: 22500,
      cogsTotal: null,
      marginPercent: null,
      stockStatus: { aman: 1, menipis: 2, habis: 3 },
    });
    expect(dashboard.lowStock[0]).toMatchObject({
      productId: "prd-1",
      productName: "Beras",
      sku: "SKU-1",
      location: "WH-BACK",
      qty: 0,
      minQty: 10,
      status: "HABIS",
    });
    expect(dashboard.recentSales[0]?.number).toBe("INV-1");
  });

  it("maps one low-stock row per product and location with its own qty and minQty", () => {
    const dashboard = mapDashboardSummary({
      asOf: "2026-12-08T01:00:00Z",
      salesTotal: "0.00",
      cogsTotal: null,
      grossProfit: null,
      marginPercent: null,
      salesSeries: [],
      stockStatus: { ok: 0, low: 1, out: 1 },
      lowStock: [
        {
          productId: "prd-1",
          location: "WAREHOUSE",
          qty: "4.000",
          minQty: "10.000",
          status: "LOW",
          product: productNode({
            thresholds: [
              { location: "WAREHOUSE", minQty: "10.000" },
              { location: "STORE", minQty: "2.000" },
            ],
          }),
        },
        {
          productId: "prd-1",
          location: "STORE",
          qty: "0.000",
          minQty: "2.000",
          status: "OUT",
          product: productNode({
            thresholds: [
              { location: "WAREHOUSE", minQty: "10.000" },
              { location: "STORE", minQty: "2.000" },
            ],
          }),
        },
      ],
      recentSales: [],
    } as unknown as WebDashboardSummaryQuery["dashboardSummary"]);

    expect(dashboard.lowStock).toEqual([
      {
        productId: "prd-1",
        productName: "Beras",
        sku: "SKU-1",
        location: "WH-BACK",
        qty: 4,
        minQty: 10,
        status: "MENIPIS",
      },
      {
        productId: "prd-1",
        productName: "Beras",
        sku: "SKU-1",
        location: "STORE-FRONT",
        qty: 0,
        minQty: 2,
        status: "HABIS",
      },
    ]);
  });

  it("maps recent sale returns and payments instead of empty arrays", () => {
    const recent = mapRecentSale({
      ...saleNode(),
      returns: [
        {
          id: "ret-1",
          returnNo: "RET-1",
          totalRefund: "7500.00",
          items: [
            {
              id: "ri-1",
              saleItemId: "si-1",
              qty: "0.500",
              qtyBase: "0.500",
              refundAmount: "7500.00",
            },
          ],
        },
      ],
      payments: [
        {
          id: "pay-1",
          method: "QRIS",
          amount: "22500.00",
          cashReceived: "0.00",
          change: "0.00",
          paidAt: "2026-12-08T01:00:00Z",
        },
      ],
    } as unknown as WebDashboardSummaryQuery["dashboardSummary"]["recentSales"][number]);

    expect(recent.status).toBe("PARTIAL_RETURN");
    expect(recent.received).toBe(22500);
    expect(recent.totalRefund).toBe(7500);
  });

  it("computes dashboard HPP and margin from net sales after returns", () => {
    const dashboard = mapDashboardSummary({
      asOf: "2026-12-08T01:00:00Z",
      salesTotal: "100.00",
      cogsTotal: "10.00",
      grossProfit: "70.00",
      marginPercent: "70.0000",
      salesSeries: [],
      stockStatus: { ok: 0, low: 0, out: 0 },
      lowStock: [],
      recentSales: [],
    } as unknown as WebDashboardSummaryQuery["dashboardSummary"]);

    expect(dashboard.marginPercent).toBe(87.5);
    expect(dashboard.hppPercent).toBe(12.5);
    expect(dashboard.marginPercent! + dashboard.hppPercent!).toBe(100);
  });

  it("computes dashboard HPP and margin without returns", () => {
    const dashboard = mapDashboardSummary({
      asOf: "2026-12-08T01:00:00Z",
      salesTotal: "100.00",
      cogsTotal: "10.00",
      grossProfit: "90.00",
      marginPercent: "90.0000",
      salesSeries: [],
      stockStatus: { ok: 0, low: 0, out: 0 },
      lowStock: [],
      recentSales: [],
    } as unknown as WebDashboardSummaryQuery["dashboardSummary"]);

    expect(dashboard.marginPercent).toBe(90);
    expect(dashboard.hppPercent).toBe(10);
    expect(dashboard.marginPercent! + dashboard.hppPercent!).toBe(100);
  });

  it("returns null dashboard percentages when net sales is zero", () => {
    const fullReturn = mapDashboardSummary({
      asOf: "2026-12-08T01:00:00Z",
      salesTotal: "100.00",
      cogsTotal: "10.00",
      grossProfit: "-10.00",
      marginPercent: "0.0000",
      salesSeries: [],
      stockStatus: { ok: 0, low: 0, out: 0 },
      lowStock: [],
      recentSales: [],
    } as unknown as WebDashboardSummaryQuery["dashboardSummary"]);
    expect(fullReturn.marginPercent).toBeNull();
    expect(fullReturn.hppPercent).toBeNull();

    const noSales = mapDashboardSummary({
      asOf: "2026-12-08T01:00:00Z",
      salesTotal: "0.00",
      cogsTotal: "0.00",
      grossProfit: "0.00",
      marginPercent: "0.0000",
      salesSeries: [],
      stockStatus: { ok: 0, low: 0, out: 0 },
      lowStock: [],
      recentSales: [],
    } as unknown as WebDashboardSummaryQuery["dashboardSummary"]);
    expect(noSales.marginPercent).toBeNull();
    expect(noSales.hppPercent).toBeNull();
  });

  it("matches the P&L report margin when returns exist", () => {
    const dashboard = mapDashboardSummary({
      asOf: "2026-12-08T01:00:00Z",
      salesTotal: "100.00",
      cogsTotal: "10.00",
      grossProfit: "70.00",
      marginPercent: "70.0000",
      salesSeries: [],
      stockStatus: { ok: 0, low: 0, out: 0 },
      lowStock: [],
      recentSales: [],
    } as unknown as WebDashboardSummaryQuery["dashboardSummary"]);
    const report = mapSalesReport({
      generatedAt: "2026-12-08T01:00:00Z",
      salesTotal: "100.00",
      cogsTotal: "10.00",
      grossProfitTotal: "70.00",
      discountTotal: "0.00",
      returnsTotal: "20.00",
      saleCount: 1,
      rows: [],
    } as unknown as WebSalesReportQuery["salesReport"]);

    expect(report.marginPercent).toBe(87.5);
    expect(dashboard.marginPercent).toBe(report.marginPercent);
    expect(dashboard.hppPercent! + dashboard.marginPercent!).toBe(100);
  });

  it("computes report margin from net sales after returns", () => {
    const report = mapSalesReport({
      generatedAt: "2026-12-08T01:00:00Z",
      salesTotal: "22500.00",
      cogsTotal: "12000.00",
      grossProfitTotal: "8000.00",
      discountTotal: "0.00",
      returnsTotal: "2500.00",
      saleCount: 1,
      rows: [],
    } as unknown as WebSalesReportQuery["salesReport"]);

    expect(report.marginPercent).toBe(40);
  });

  it("maps sales/inventory/finance report DTOs", () => {
    const sales = mapSalesReport({
      generatedAt: "2026-12-08T01:00:00Z",
      salesTotal: "22500.00",
      cogsTotal: "12000.00",
      grossProfitTotal: "10500.00",
      discountTotal: "0.00",
      returnsTotal: "0.00",
      saleCount: 1,
      rows: [
        {
          groupKey: "2026-12-08",
          groupLabel: "2026-12-08",
          qtyBase: "1.500",
          saleCount: 1,
          sales: "22500.00",
          cogs: "12000.00",
          grossProfit: "10500.00",
          discount: "0.00",
          returns: "0.00",
        },
      ],
    } as unknown as WebSalesReportQuery["salesReport"]);
    expect(sales.rows[0]).toMatchObject({ qtyBase: 1.5, sales: 22500 });
    expect(sales.marginPercent).toBe(46.67);

    const inventory = mapInventoryReport({
      generatedAt: "2026-12-08T01:00:00Z",
      totalValue: "150000.00",
      lowCount: 1,
      outCount: 0,
      rows: [
        {
          location: "WAREHOUSE",
          openingQty: "10.000",
          receivedQty: "2.000",
          soldQty: "0.000",
          adjustedQty: "0.000",
          closingQty: "12.000",
          minQty: "10.000",
          status: "OK",
          avgCost: "12000.00",
          value: "144000.00",
          product: productNode(),
        },
        {
          location: "STORE",
          openingQty: "1.000",
          receivedQty: "0.000",
          soldQty: "0.500",
          adjustedQty: "0.000",
          closingQty: "0.500",
          minQty: "4.000",
          status: "LOW",
          avgCost: "12000.00",
          value: "6000.00",
          product: productNode(),
        },
      ],
    } as unknown as WebInventoryReportQuery["inventoryReport"]);
    expect(inventory.rows[0]).toMatchObject({
      location: "WH-BACK",
      closingQty: 12,
      status: "AMAN",
      value: 144000,
    });
    expect(inventory.totalValue).toBe(150000);
    expect(moneySum(inventory.rows.map((row) => row.value))).toBe(
      inventory.totalValue,
    );

    const finance = mapFinanceReport({
      generatedAt: "2026-12-08T01:00:00Z",
      cashIn: "50000.00",
      cashOut: "25000.00",
      netCash: "25000.00",
      payablesOutstanding: "100000.00",
      receivablesOutstanding: "40000.00",
      byCategory: [
        { category: "SALES", type: "IN", amount: "50000.00", count: 2 },
      ],
    } as unknown as WebFinanceReportQuery["financeReport"]);
    expect(finance).toMatchObject({ netCash: 25000 });
    expect(finance.byCategory[0]).toMatchObject({
      category: "Penjualan",
      amount: 50000,
    });
  });
});
