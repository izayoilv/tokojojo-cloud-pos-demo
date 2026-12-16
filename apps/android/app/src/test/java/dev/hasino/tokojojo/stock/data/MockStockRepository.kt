package dev.hasino.tokojojo.stock.data

class MockStockRepository : StockRepository {
    override val products: List<Product> = MockData.products
    override val movements: Map<String, List<StockMovement>> = MockData.movements
    override val suppliers: List<Supplier> = MockData.suppliers
    override val receipts: List<Receipt> = MockData.receipts
    override val adjustments: List<Adjustment> = MockData.adjustments
    override val transfers: List<Transfer> = MockData.transfers
    override val opnames: List<Opname> = MockData.opnames
}
