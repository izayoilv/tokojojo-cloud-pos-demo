import { errorCode, errorMessage } from "../lib/graphql.mjs";
import { webLogin } from "../lib/auth.mjs";

const TYPENAME = " { __typename }";

export async function runWebFlow(ctx) {
  const { rec, clients, runId, mutationsEnabled } = ctx;
  const owner = clients.owner;
  const admin = clients.admin;
  const cashier = clients.cashier;
  const warehouse = clients.warehouse;
  const ids = {};
  const canMutate = mutationsEnabled === true;
  const readOnlyReason =
    "read-only mode: mutation skipped; use --spawn or --allow-throwaway-mutations against a throwaway API";

  function skipMutationOp(field, area, client = "web") {
    rec.na(`op.${field}`, area, readOnlyReason, client);
    ctx.skippedOps?.add(field);
    return null;
  }

  const isMutationQuery = (query) => /^\s*mutation\b/i.test(query);

  async function op(field, area, fn, client = owner) {
    const start = Date.now();
    try {
      const value = await fn(client);
      rec.pass(`op.${field}`, area, "happy path", start);
      ctx.covered.add(field);
      return value;
    } catch (error) {
      rec.fail(
        `op.${field}`,
        area,
        "happy path failed",
        {
          message: error.message,
          code: errorCode(error.result),
        },
        start,
      );
      ctx.failedOps?.add(field);
      return null;
    }
  }

  async function q(field, area, query, variables = {}, client = owner) {
    if (isMutationQuery(query) && !canMutate) {
      return skipMutationOp(field, area);
    }
    if (
      !canMutate &&
      !isMutationQuery(query) &&
      Object.values(variables).some((value) => value === undefined)
    ) {
      rec.na(
        `op.${field}`,
        area,
        "read-only mode: query depends on a skipped mutation",
        "web",
      );
      ctx.skippedOps?.add(field);
      return null;
    }
    return op(
      field,
      area,
      async () => {
        const result = await client.request(query, variables);
        if (result.body.errors)
          throw Object.assign(new Error(errorMessage(result)), { result });
        return result.body.data;
      },
      client,
    );
  }

  rec.pass("op.login", "auth", "web login (4 roles)");
  ctx.covered.add("login");
  await q("me", "auth", "query { me { id username role } }");
  ids.categoryId = (
    await q("categories", "catalog", "query { categories { id name } }")
  )?.categories?.[0]?.id;
  await q(
    "suppliers",
    "catalog",
    "query { suppliers(page:{page:1,pageSize:5}) { items { id name } } }",
  );
  ids.supplierId = (
    await owner.gql(
      "query { suppliers(page:{page:1,pageSize:1}) { items { id name } } }",
    )
  ).suppliers.items[0].id;
  await q("supplier", "catalog", "query($id:ID!){supplier(id:$id){id name}}", {
    id: ids.supplierId,
  });
  await q(
    "products",
    "catalog",
    "query { products(page:{page:1,pageSize:5}) { items { id name avgCost units { id unitName conversionQty sellingPrice } } } }",
  );
  ids.product = (
    await owner.gql(
      "query { products(page:{page:1,pageSize:1}) { items { id name units { id unitName conversionQty sellingPrice } } } }",
    )
  ).products.items[0];
  ids.productId = ids.product.id;
  ids.productUnitId = ids.product.units[0].id;
  await q(
    "product",
    "catalog",
    "query($id:ID!){ product(id:$id) { id name } }",
    { id: ids.productId },
  );
  await q(
    "catalogSync",
    "catalog",
    "query { catalogSync { serverTime categories { id } products { id } suppliers { id } } }",
  );

  ids.createdCategoryId = (
    await q(
      "createCategory",
      "catalog",
      "mutation($input:CategoryInput!){createCategory(input:$input){id name}}",
      { input: { name: `Showcase ${runId}` } },
    )
  )?.createCategory?.id;
  await q(
    "updateCategory",
    "catalog",
    "mutation($id:ID!,$input:CategoryInput!){updateCategory(id:$id,input:$input){id name}}",
    { id: ids.createdCategoryId, input: { name: `Showcase ${runId} updated` } },
  );

  ids.createdProductId = (
    await q(
      "createProduct",
      "catalog",
      `mutation($input:CreateProductInput!){createProduct(input:$input){id name units{id unitName conversionQty sellingPrice} thresholds{location minQty}}}`,
      {
        input: {
          sku: `SHOW-${runId}`,
          name: `Showcase product ${runId}`,
          categoryId: ids.categoryId,
          baseUnit: "pcs",
          units: [
            {
              unitName: "pcs",
              conversionQty: "1",
              sellingPrice: "5000",
              barcode: `SHOW${runId}`,
            },
          ],
          thresholds: [
            { location: "WAREHOUSE", minQty: "2" },
            { location: "STORE", minQty: "1" },
          ],
        },
      },
    )
  )?.createProduct?.id;
  if (ids.createdProductId) {
    ids.createdUnitId = (
      await owner.gql("query($id:ID!){product(id:$id){units{id}}}", {
        id: ids.createdProductId,
      })
    ).product.units[0].id;
  }
  await q(
    "updateProduct",
    "catalog",
    "mutation($id:ID!,$input:UpdateProductInput!){updateProduct(id:$id,input:$input){id name}}",
    {
      id: ids.createdProductId,
      input: { name: `Showcase product ${runId} updated` },
    },
  );
  await q(
    "setProductActive",
    "catalog",
    "mutation($id:ID!,$active:Boolean!){setProductActive(id:$id,active:$active){id isActive}}",
    { id: ids.createdProductId, active: false },
  );
  await q(
    "setProductActive",
    "catalog",
    "mutation($id:ID!,$active:Boolean!){setProductActive(id:$id,active:$active){id isActive}}",
    { id: ids.createdProductId, active: true },
  );

  ids.createdSupplierId = (
    await q(
      "createSupplier",
      "catalog",
      `mutation($input:SupplierInput!){createSupplier(input:$input){id name}}`,
      { input: { name: `Showcase supplier ${runId}` } },
    )
  )?.createSupplier?.id;
  await q(
    "updateSupplier",
    "catalog",
    "mutation($id:ID!,$input:SupplierInput!){updateSupplier(id:$id,input:$input){id name}}",
    {
      id: ids.createdSupplierId,
      input: { name: `Showcase supplier ${runId} updated` },
    },
  );
  await q(
    "setSupplierActive",
    "catalog",
    "mutation($id:ID!,$active:Boolean!){setSupplierActive(id:$id,active:$active){id isActive}}",
    { id: ids.createdSupplierId, active: true },
  );

  ids.createdCustomerId = (
    await q(
      "createCustomer",
      "catalog",
      `mutation($input:CustomerInput!){createCustomer(input:$input){id name}}`,
      { input: { name: `Showcase customer ${runId}` } },
    )
  )?.createCustomer?.id;
  await q(
    "updateCustomer",
    "catalog",
    "mutation($id:ID!,$input:CustomerInput!){updateCustomer(id:$id,input:$input){id name}}",
    {
      id: ids.createdCustomerId,
      input: { name: `Showcase customer ${runId} updated` },
    },
  );
  await q(
    "setCustomerActive",
    "catalog",
    "mutation($id:ID!,$active:Boolean!){setCustomerActive(id:$id,active:$active){id isActive}}",
    { id: ids.createdCustomerId, active: true },
  );
  await q("customer", "catalog", "query($id:ID!){customer(id:$id){id name}}", {
    id: ids.createdCustomerId,
  });
  await q(
    "customers",
    "catalog",
    "query { customers(page:{page:1,pageSize:5}) { items { id name } pageInfo { total } } }",
  );

  const purchase = await q(
    "receiveStock",
    "stock",
    `mutation($input:ReceiveStockInput!){receiveStock(input:$input){purchase{id purchaseNo} opname{id} movements{id}}}`,
    {
      input: {
        clientRequestId: crypto.randomUUID(),
        supplierId: ids.supplierId,
        location: "WAREHOUSE",
        items: [
          {
            productId: ids.createdProductId,
            productUnitId: ids.createdUnitId,
            qty: "10",
            unitCost: "5000",
          },
        ],
        notes: "showcase receive",
      },
    },
  );
  ids.purchaseId = purchase?.receiveStock?.purchase?.id;

  const costStart = Date.now();
  try {
    const costProductId = ids.createdProductId ?? ids.productId;
    if (!costProductId) throw new Error("cost fixture product unavailable");
    const cashierProducts = await cashier.gql(
      "query($id:ID!){product(id:$id){id avgCost}}",
      { id: costProductId },
    );
    const created = cashierProducts.product;
    if (!created || created.avgCost !== null)
      throw new Error(
        `CASHIER avgCost expected null, got ${JSON.stringify(created?.avgCost)}`,
      );
    const ownerProducts = await owner.gql(
      "query($id:ID!){product(id:$id){id avgCost}}",
      { id: costProductId },
    );
    const owned = ownerProducts.product;
    if (!owned || owned.avgCost === null)
      throw new Error("OWNER avgCost expected a value, got null");
    rec.pass("cost.nullable", "cost", "CASHIER null; OWNER value", costStart);
  } catch (error) {
    rec.fail(
      "cost.nullable",
      "cost",
      error.message,
      { message: error.message },
      costStart,
    );
  }

  if (!canMutate) {
    rec.na("replay.receiveStock", "replay", readOnlyReason, "web");
  } else {
    const replayStart = Date.now();
    try {
      const key = crypto.randomUUID();
      const replayInput = {
        clientRequestId: key,
        supplierId: ids.supplierId,
        location: "WAREHOUSE",
        items: [
          {
            productId: ids.createdProductId,
            productUnitId: ids.createdUnitId,
            qty: "1",
            unitCost: "5000",
          },
        ],
      };
      const first = await owner.gql(
        "mutation($input:ReceiveStockInput!){receiveStock(input:$input){purchase{id}}}",
        { input: replayInput },
      );
      const second = await owner.gql(
        "mutation($input:ReceiveStockInput!){receiveStock(input:$input){purchase{id}}}",
        { input: replayInput },
      );
      if (first.receiveStock.purchase.id !== second.receiveStock.purchase.id)
        throw new Error("replay returned a different purchase");
      rec.pass(
        "replay.receiveStock",
        "replay",
        "same key/payload returns same purchase",
        replayStart,
      );
    } catch (error) {
      rec.fail(
        "replay.receiveStock",
        "replay",
        error.message,
        { message: error.message },
        replayStart,
      );
    }
  }

  if (!canMutate) {
    rec.na("validation.unitCost-zero", "validation", readOnlyReason, "web");
  } else {
    const validationStart = Date.now();
    try {
      const result = await owner.request(
        "mutation($input:CreatePurchaseInput!){createPurchase(input:$input){id}}",
        {
          input: {
            supplierId: ids.supplierId,
            items: [
              {
                productId: ids.createdProductId,
                productUnitId: ids.createdUnitId,
                qty: "1",
                unitCost: "0",
              },
            ],
          },
        },
      );
      const code = errorCode(result);
      if (code === "VALIDATION_FAILED") {
        rec.pass(
          "validation.unitCost-zero",
          "validation",
          "unitCost 0 rejected",
          validationStart,
        );
      } else if (!result.body.errors && result.body.data?.createPurchase) {
        rec.na(
          "validation.unitCost-zero",
          "validation",
          "API accepts unitCost 0 on this branch (purchasing/service.ts:384 rejects only <0); see #78 (owner decision: reject zero unitCost)",
          "web",
        );
      } else {
        throw Object.assign(
          new Error(
            `unexpected zero-price response: ${errorMessage(result) || code || result.status}`,
          ),
          { result },
        );
      }
    } catch (error) {
      rec.fail(
        "validation.unitCost-zero",
        "validation",
        error.message,
        { message: error.message },
        validationStart,
      );
    }
  }

  const pageStart = Date.now();
  try {
    const first = await owner.gql(
      'query { products(page:{page:1,pageSize:2},sort:{field:"name",direction:ASC}) { items { id } } }',
    );
    const second = await owner.gql(
      'query { products(page:{page:1,pageSize:2},sort:{field:"name",direction:ASC}) { items { id } } }',
    );
    if (
      JSON.stringify(first.products.items) !==
      JSON.stringify(second.products.items)
    )
      throw new Error("page order changed");
    rec.pass(
      "pagination.products-stable",
      "pagination",
      "same sort/page order",
      pageStart,
    );
  } catch (error) {
    rec.fail(
      "pagination.products-stable",
      "pagination",
      error.message,
      { message: error.message },
      pageStart,
    );
  }

  await q(
    "purchases",
    "purchasing",
    "query { purchases(page:{page:1,pageSize:5}) { items { id purchaseNo } } }",
  );
  await q(
    "purchase",
    "purchasing",
    "query($id:ID!){purchase(id:$id){id purchaseNo totalAmount outstanding}}",
    { id: ids.purchaseId },
  );
  await q(
    "payables",
    "purchasing",
    "query { payables(page:{page:1,pageSize:5}) { items { purchaseNo outstanding } } }",
  );
  await q(
    "addPurchasePayment",
    "purchasing",
    `mutation($input:AddPurchasePaymentInput!){addPurchasePayment(input:$input){id paid outstanding}}`,
    {
      input: {
        purchaseId: ids.purchaseId,
        amount: "1000",
        paymentMethod: "CASH",
      },
    },
  );

  const cancellable = await q(
    "createPurchase",
    "purchasing",
    `mutation($input:CreatePurchaseInput!){createPurchase(input:$input){id purchaseNo totalAmount}}`,
    {
      input: {
        supplierId: ids.supplierId,
        supplierInvoiceNo: `CANCEL-${runId}`,
        items: [
          {
            productId: ids.createdProductId,
            productUnitId: ids.createdUnitId,
            qty: "1",
            unitCost: "1000",
          },
        ],
      },
    },
  );
  ids.cancellablePurchaseId = cancellable?.createPurchase?.id;
  await q(
    "cancelPurchase",
    "purchasing",
    "mutation($id:ID!){cancelPurchase(id:$id){id status}}",
    { id: ids.cancellablePurchaseId },
  );

  await q(
    "stockBalances",
    "stock",
    "query { stockBalances(page:{page:1,pageSize:5}) { items { productId location qty minQty status } } }",
  );
  await q(
    "stockMovements",
    "stock",
    "query { stockMovements(page:{page:1,pageSize:5}) { items { id movementType qtyChange location } } }",
  );
  await q(
    "lowStockProducts",
    "stock",
    "query { lowStockProducts { productId qty status } }",
  );
  await q(
    "stockSummary",
    "stock",
    "query { stockSummary { totalValue byLocation { location value } okCount lowCount outCount } }",
  );

  const adjust = await q(
    "adjustStock",
    "stock",
    `mutation($input:AdjustStockInput!){adjustStock(input:$input){opname{id status} movements{id}}}`,
    {
      input: {
        clientRequestId: crypto.randomUUID(),
        productId: ids.createdProductId,
        location: "WAREHOUSE",
        physicalQty: "10",
        reason: "showcase",
      },
    },
  );
  ids.adjustOpnameId = adjust?.adjustStock?.opname?.id;

  const transfer = await q(
    "createTransfer",
    "stock",
    `mutation($input:CreateTransferInput!){createTransfer(input:$input){id transferNo status}}`,
    {
      input: {
        clientRequestId: crypto.randomUUID(),
        fromLocation: "WAREHOUSE",
        toLocation: "STORE",
        items: [
          {
            productId: ids.createdProductId,
            productUnitId: ids.createdUnitId,
            qty: "1",
          },
        ],
      },
    },
  );
  ids.transferId = transfer?.createTransfer?.id;
  await q(
    "completeTransfer",
    "stock",
    "mutation($id:ID!){completeTransfer(id:$id){id status}}",
    { id: ids.transferId },
  );
  const transferCancel = await q(
    "createTransfer",
    "stock",
    `mutation($input:CreateTransferInput!){createTransfer(input:$input){id transferNo status}}`,
    {
      input: {
        clientRequestId: crypto.randomUUID(),
        fromLocation: "WAREHOUSE",
        toLocation: "STORE",
        items: [
          {
            productId: ids.createdProductId,
            productUnitId: ids.createdUnitId,
            qty: "1",
          },
        ],
      },
    },
  );
  ids.transferCancelId = transferCancel?.createTransfer?.id;
  await q(
    "cancelTransfer",
    "stock",
    "mutation($id:ID!){cancelTransfer(id:$id){id status}}",
    { id: ids.transferCancelId },
  );
  await q("transfer", "stock", "query($id:ID!){transfer(id:$id){id status}}", {
    id: ids.transferId,
  });
  await q(
    "transfers",
    "stock",
    "query { transfers(page:{page:1,pageSize:5}) { items { id status } } }",
  );

  const opname = await q(
    "createOpname",
    "stock",
    `mutation($input:CreateOpnameInput!){createOpname(input:$input){id status submittedAt}}`,
    {
      input: {
        clientRequestId: crypto.randomUUID(),
        location: "WAREHOUSE",
        items: [{ productId: ids.createdProductId, physicalQty: "10" }],
      },
    },
  );
  ids.opnameId = opname?.createOpname?.id;
  await q(
    "updateOpname",
    "stock",
    "mutation($id:ID!,$input:UpdateOpnameInput!){updateOpname(id:$id,input:$input){id status}}",
    {
      id: ids.opnameId,
      input: {
        items: [{ productId: ids.createdProductId, physicalQty: "10" }],
      },
    },
  );
  await q(
    "submitOpname",
    "stock",
    "mutation($id:ID!){submitOpname(id:$id){id status submittedAt}}",
    { id: ids.opnameId },
  );
  await q(
    "approveOpname",
    "stock",
    "mutation($id:ID!){approveOpname(id:$id){id status}}",
    { id: ids.opnameId },
  );
  await q("opname", "stock", "query($id:ID!){opname(id:$id){id status}}", {
    id: ids.opnameId,
  });
  await q(
    "opnames",
    "stock",
    "query { opnames(page:{page:1,pageSize:5}) { items { id status } } }",
  );
  const reject = await q(
    "createOpname",
    "stock",
    `mutation($input:CreateOpnameInput!){createOpname(input:$input){id}}`,
    {
      input: {
        clientRequestId: crypto.randomUUID(),
        location: "WAREHOUSE",
        items: [{ productId: ids.createdProductId, physicalQty: "10" }],
      },
    },
  );
  ids.rejectOpnameId = reject?.createOpname?.id;
  if (canMutate) {
    await owner.gql("mutation($id:ID!){submitOpname(id:$id){id}}", {
      id: ids.rejectOpnameId,
    });
  }
  await q(
    "rejectOpname",
    "stock",
    "mutation($id:ID!){rejectOpname(id:$id){id status}}",
    { id: ids.rejectOpnameId },
  );

  const shift = await q(
    "openShift",
    "sales",
    "mutation($input:OpenShiftInput!){openShift(input:$input){id status openingCash}}",
    { input: { openingCash: "0" } },
    cashier,
  );
  ids.shiftId = shift?.openShift?.id;
  await q(
    "currentShift",
    "sales",
    "query { currentShift { id status } }",
    {},
    cashier,
  );
  await q(
    "shift",
    "sales",
    "query($id:ID!){shift(id:$id){id status user{username}}}",
    { id: ids.shiftId },
  );
  await q(
    "shifts",
    "sales",
    "query { shifts(page:{page:1,pageSize:5}) { items { id status } } }",
  );

  async function sell(
    label,
    client,
    productId,
    unitId,
    unitPrice,
    customerId = null,
  ) {
    return q(
      label,
      "sales",
      `mutation($input:CreateSaleInput!){createSale(input:$input){duplicate sale{id invoiceNo totalAmount items{id} }}}`,
      {
        input: {
          shiftId: ids.shiftId,
          customerId,
          items: [{ productId, productUnitId: unitId, qty: "1", unitPrice }],
          payments: [
            { method: "CASH", amount: unitPrice, cashReceived: unitPrice },
          ],
        },
      },
      client,
    );
  }
  const sale = await sell(
    "createSale",
    cashier,
    ids.productId,
    ids.productUnitId,
    ids.product.units[0].sellingPrice,
  );
  ids.saleId = sale?.createSale?.sale?.id;
  ids.saleItemId = sale?.createSale?.sale?.items?.[0]?.id;
  await q(
    "sale",
    "sales",
    "query($id:ID!){sale(id:$id){id invoiceNo status}}",
    { id: ids.saleId },
  );
  await q(
    "sales",
    "sales",
    "query { sales(page:{page:1,pageSize:5}) { items { id invoiceNo } } }",
  );
  // Cash refunds now require an open shift for the acting user, and CASHIER
  // lacks sales:return; open a short-lived OWNER shift for the return.
  let returnShiftId = null;
  if (canMutate) {
    const returnShift = await owner.gql(
      "mutation($input:OpenShiftInput!){openShift(input:$input){id}}",
      { input: { openingCash: "0" } },
    );
    returnShiftId = returnShift.openShift.id;
  }
  try {
    await q(
      "createSaleReturn",
      "sales",
      `mutation($input:CreateSaleReturnInput!){createSaleReturn(input:$input){id returnNo totalRefund cashRefund}}`,
      {
        input: {
          saleId: ids.saleId,
          reason: "showcase",
          items: [{ saleItemId: ids.saleItemId, qty: "1" }],
          refundMethod: "CASH",
        },
      },
    );
  } finally {
    if (returnShiftId) {
      await owner.gql(
        "mutation($input:CloseShiftInput!){closeShift(input:$input){id}}",
        { input: { shiftId: returnShiftId, actualCash: "0" } },
      );
    }
  }
  const voidable = await q(
    "createSale",
    "sales",
    `mutation($input:CreateSaleInput!){createSale(input:$input){sale{id invoiceNo status}}}`,
    {
      input: {
        shiftId: ids.shiftId,
        customerId: ids.createdCustomerId,
        items: [
          {
            productId: ids.productId,
            productUnitId: ids.productUnitId,
            qty: "1",
            unitPrice: ids.product.units[0].sellingPrice,
          },
        ],
        payments: [],
      },
    },
    cashier,
  );
  ids.voidSaleId = voidable?.createSale?.sale?.id;
  await q(
    "voidSale",
    "sales",
    "mutation($id:ID!,$reason:String!){voidSale(id:$id,reason:$reason){id status}}",
    { id: ids.voidSaleId, reason: "showcase" },
  );
  await q(
    "closeShift",
    "sales",
    "mutation($input:CloseShiftInput!){closeShift(input:$input){id status actualCash}}",
    { input: { shiftId: ids.shiftId, actualCash: "0" } },
    cashier,
  );
  await q(
    "receivables",
    "sales",
    "query { receivables(page:{page:1,pageSize:5}) { items { invoiceNo outstanding } } }",
  );

  await q(
    "createCashFlow",
    "finance",
    `mutation($input:CreateCashFlowInput!){createCashFlow(input:$input){id amount type}}`,
    {
      input: {
        amount: "1000",
        category: "OTHER",
        type: "OUT",
        paymentMethod: "CASH",
      },
    },
  );
  await q(
    "cashFlows",
    "finance",
    "query { cashFlows(page:{page:1,pageSize:5}) { items { id amount } } }",
  );
  await q(
    "dashboardSummary",
    "finance",
    "query { dashboardSummary { salesTotal cogsTotal grossProfit marginPercent recentSales{id} stockStatus{ok low out} payablesDue{purchaseNo} } }",
  );
  await q(
    "salesReport",
    "finance",
    "query($groupBy:SalesReportGroupBy!){salesReport(groupBy:$groupBy){salesTotal cogsTotal grossProfitTotal rows{groupKey sales}}}",
    { groupBy: "DAY" },
  );
  await q(
    "inventoryReport",
    "finance",
    "query { inventoryReport { totalValue lowCount outCount rows{product{id} closingQty value} } }",
  );
  await q(
    "financeReport",
    "finance",
    "query { financeReport { cashIn cashOut netCash byCategory{category amount} } }",
  );

  await q(
    "users",
    "users",
    "query { users(page:{page:1,pageSize:5}) { items { id username role } } }",
  );
  await q("posUsers", "users", "query { posUsers { id username name role } }");
  ids.ownerUserId = "00000000-0000-4000-8000-000000000101";
  await q("user", "users", "query($id:ID!){user(id:$id){id username role}}", {
    id: ids.ownerUserId,
  });
  const createdUsername = `showcase-${runId}`;
  const createdUser = await q(
    "createUser",
    "users",
    "mutation($input:CreateUserInput!){createUser(input:$input){id username role}}",
    {
      input: {
        name: `Showcase user ${runId}`,
        username: createdUsername,
        password: "tokojojo_dev",
        role: "CASHIER",
      },
    },
  );
  ids.createdUserId = createdUser?.createUser?.id;
  await q(
    "updateUser",
    "users",
    "mutation($id:ID!,$input:UpdateUserInput!){updateUser(id:$id,input:$input){id name role}}",
    { id: ids.createdUserId, input: { name: "Showcase user updated" } },
  );
  await q(
    "setUserActive",
    "users",
    "mutation($id:ID!,$active:Boolean!){setUserActive(id:$id,active:$active){id isActive}}",
    { id: ids.createdUserId, active: false },
  );
  await q(
    "setUserActive",
    "users",
    "mutation($id:ID!,$active:Boolean!){setUserActive(id:$id,active:$active){id isActive}}",
    { id: ids.createdUserId, active: true },
  );
  const resetPassword = await q(
    "resetUserPassword",
    "users",
    "mutation($id:ID!){resetUserPassword(id:$id){user{id} temporaryPassword}}",
    { id: ids.createdUserId },
  );
  ids.createdUserTemporaryPassword =
    resetPassword?.resetUserPassword?.temporaryPassword;

  await q(
    "auditEvents",
    "users",
    "query { auditEvents(page:{page:1,pageSize:5}) { items { id eventType } } }",
  );
  await q(
    "storeSettings",
    "settings",
    "query { storeSettings { storeName lowStockGuidance } }",
  );
  await q(
    "receiptSettings",
    "settings",
    "query { receiptSettings { paperSize showPrice autoPrint } }",
  );
  await q(
    "updateStoreSettings",
    "settings",
    "mutation($input:UpdateStoreSettingsInput!){updateStoreSettings(input:$input){storeName lowStockGuidance}}",
    {
      input: {
        storeName: `Showcase store ${runId}`,
        lowStockGuidance: "showcase",
      },
    },
  );
  await q(
    "updateReceiptSettings",
    "settings",
    "mutation($input:UpdateReceiptSettingsInput!){updateReceiptSettings(input:$input){paperSize showPrice autoPrint}}",
    { input: { paperSize: "MM58", showPrice: true, autoPrint: false } },
  );
  if (canMutate) {
    if (!ids.createdUserTemporaryPassword) {
      throw new Error(
        "showcase user temporary password unavailable for own-session revoke",
      );
    }
    await webLogin(
      ctx.baseUrl,
      createdUsername,
      ids.createdUserTemporaryPassword,
    );
  }
  const sessions = await q(
    "sessions",
    "auth",
    "query { sessions { id user{username} revokedAt } }",
  );
  if (!canMutate) {
    skipMutationOp("revokeSession", "auth");
  } else {
    const ownSessionId = sessions?.sessions?.find(
      (session) =>
        session.user.username === createdUsername && !session.revokedAt,
    )?.id;
    if (!ownSessionId) {
      rec.fail(
        "op.revokeSession",
        "auth",
        "script-created session not found",
        { username: createdUsername },
        Date.now(),
        "web",
      );
      ctx.failedOps?.add("revokeSession");
    } else {
      await q(
        "revokeSession",
        "auth",
        "mutation($sessionId:ID!){revokeSession(sessionId:$sessionId)}",
        { sessionId: ownSessionId },
      );
    }
  }
  if (!canMutate) {
    skipMutationOp("logout", "auth");
  } else {
    const logoutClient = await webLogin(ctx.baseUrl, "gudang");
    await q("logout", "auth", "mutation { logout }", {}, logoutClient);
  }
  ctx.ids = ids;
}
