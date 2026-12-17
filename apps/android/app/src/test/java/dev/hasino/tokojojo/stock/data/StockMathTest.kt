package dev.hasino.tokojojo.stock.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.math.BigDecimal

class StockMathTest {
    private val bungkus = ProductUnit("U-1", "Bungkus", 1.toBigDecimal(), 3_200, "899000000001")
    private val dus = ProductUnit("U-2", "Dus", 40.toBigDecimal(), 128_000, "899000000002")
    private val indomie =
        Product(
            id = "PRD-003",
            sku = "MIE-IND-003",
            barcode = "089686010947",
            name = "Indomie Mi Instan Goreng Spesial 85g",
            category = "Makanan Instan",
            units = listOf(bungkus, dus),
            cost = 2_720,
            price = 3_200,
            warehouseStock = 320.toBigDecimal(),
            storeStock = 85.toBigDecimal(),
            minWarehouse = 120.toBigDecimal(),
            minStore = 40.toBigDecimal(),
        )

    @Test
    fun `base unit is the conversion one unit`() {
        assertEquals(bungkus, indomie.baseUnit)
    }

    @Test
    fun `receive line converts selected unit to base quantity`() {
        val line = ReceiveLine(indomie.id, dus.id, quantity = 2.toBigDecimal(), unitCost = 110_000)
        assertEquals(BigDecimal("80"), baseQuantity(indomie, line))
        assertEquals(220_000L, lineSubtotal(line))
    }

    @Test
    fun `stock status uses per-location thresholds`() {
        assertEquals(StockStatus.AMAN, stockStatus(indomie))
        assertEquals(
            StockStatus.MENIPIS,
            stockStatus(indomie.copy(storeStock = 40.toBigDecimal())),
        )
        assertEquals(
            StockStatus.HABIS,
            stockStatus(indomie.copy(warehouseStock = BigDecimal.ZERO, storeStock = BigDecimal.ZERO)),
        )
    }

    @Test
    fun `inventory and retail value use base stock`() {
        assertEquals(1_101_600L, inventoryValue(listOf(indomie)))
        assertEquals(1_296_000L, retailValue(listOf(indomie)))
    }

    @Test
    fun `unit cost parser accepts whole rupiah and rejects invalid text`() {
        assertEquals(5_000L, parseUnitCost("5000"))
        assertEquals(5_000L, parseUnitCost("5.000"))
        assertNull(parseUnitCost(""))
        assertNull(parseUnitCost("-5000"))
        assertNull(parseUnitCost("5.000,50"))
        assertNull(parseUnitCost("5000.50"))
        assertNull(parseUnitCost("abc"))
    }

    @Test
    fun `inventory value is null when any cost is missing`() {
        assertNull(inventoryValue(listOf(indomie, indomie.copy(id = "PRD-999", cost = null))))
    }

    @Test
    fun `scan resolves a unit barcode to that unit`() {
        val match = resolveScan(listOf(indomie), dus.barcode)

        assertEquals(indomie, match?.product)
        assertEquals(dus, match?.unit)
        assertEquals(BigDecimal("80"), baseQuantity(indomie, ReceiveLine(indomie.id, match!!.unit.id, 2.toBigDecimal(), 0)))
    }

    @Test
    fun `scan falls back from product barcode to base unit`() {
        val match = resolveScan(listOf(indomie), indomie.barcode)

        assertEquals(bungkus, match?.unit)
    }

    @Test
    fun `search matches name sku and barcode`() {
        val beras =
            indomie.copy(
                id = "PRD-001",
                sku = "SMB-BRS-001",
                barcode = "8992761110012",
                name = "Beras Setra Ramos 5kg",
            )
        val products = listOf(indomie, beras)

        assertEquals(listOf(beras), searchProducts(products, "beras"))
        assertEquals(listOf(beras), searchProducts(products, "smb-brs"))
        assertEquals(listOf(beras), searchProducts(products, "8992761"))
        assertEquals(products, searchProducts(products, ""))
    }

    @Test
    fun `HABIS filter returns products with zero total stock`() {
        val empty = indomie.copy(id = "PRD-EMPTY", warehouseStock = BigDecimal.ZERO, storeStock = BigDecimal.ZERO)
        assertEquals(
            listOf(empty),
            filterStockProducts(
                listOf(indomie, empty),
                query = "",
                statusFilter = "HABIS",
                location = Location.WAREHOUSE,
            ),
        )
    }

    @Test
    fun `MENIPIS filter is not hidden by a zero location balance`() {
        val storeEmpty =
            indomie.copy(
                id = "PRD-STORE-EMPTY",
                warehouseStock = 320.toBigDecimal(),
                storeStock = BigDecimal.ZERO,
                minStore = 10.toBigDecimal(),
            )
        assertEquals(
            listOf(storeEmpty),
            filterStockProducts(
                listOf(indomie, storeEmpty),
                query = "",
                statusFilter = "MENIPIS",
                location = Location.STORE,
            ),
        )
    }

    @Test
    fun `location filter keeps negative balances visible`() {
        val negative = indomie.copy(id = "PRD-NEG", warehouseStock = BigDecimal("-2"), storeStock = BigDecimal.ZERO)
        assertEquals(
            listOf(indomie, negative),
            filterStockProducts(
                listOf(indomie, negative),
                query = "",
                statusFilter = "SEMUA",
                location = Location.WAREHOUSE,
            ),
        )
    }

    @Test
    fun `variance and adjustment value handle negative system stock`() {
        assertEquals(BigDecimal("-3"), stockVariance(system = BigDecimal("-1"), physical = BigDecimal("-4")))
        assertEquals(-96_000L, adjustmentValue(stockVariance(BigDecimal("4"), BigDecimal.ZERO), unitCost = 24_000))
    }

    @Test
    fun `fractional stock formats with three decimals`() {
        assertEquals("0.500", formatQuantity(BigDecimal("0.5")))
        assertEquals("12.250", formatQuantity(BigDecimal("12.25")))
    }

    @Test
    fun `fractional server quantities survive the UI model`() {
        val product =
            StockProduct(
                id = "p1",
                sku = "SKU-1",
                name = "Produk",
                categoryId = "c1",
                categoryName = "Kategori",
                baseUnit = "Pcs",
                avgCost = null,
                isActive = true,
                units = emptyList(),
                thresholds = emptyList(),
                warehouseQty = BigDecimal("0.500"),
                storeQty = BigDecimal("12.250"),
            )

        val ui = product.toUiProduct()

        assertEquals(BigDecimal("0.500"), ui.warehouseStock)
        assertEquals(BigDecimal("12.250"), ui.storeStock)
        assertEquals("0.500", formatQuantity(ui.warehouseStock))
        assertEquals("12.250", formatQuantity(ui.storeStock))
    }

    @Test
    fun `catalog label warns when only the first page is loaded`() {
        assertEquals("12 produk", catalogCountLabel(12, 12))
        assertEquals("Menampilkan 100 produk pertama dari 250", catalogCountLabel(100, 250))
        assertEquals(
            "Menampilkan 100 produk pertama dari 250 · filter lokal",
            catalogCountLabel(100, 250, filteredLocally = true),
        )
    }

    @Test
    fun `null stock value is not available`() {
        assertEquals("Tidak tersedia", formatStockValue(null))
        assertEquals("Rp 0", formatStockValue(BigDecimal.ZERO))
    }

    @Test
    fun `quantity parser accepts up to three decimals and comma or dot`() {
        assertEquals("0.500", parseQuantity("0.5")?.let(::formatQuantity))
        assertEquals("0.500", parseQuantity("0.500")?.let(::formatQuantity))
        assertEquals("12.250", parseQuantity("12.250")?.let(::formatQuantity))
        assertEquals("1.500", parseQuantity("1,5")?.let(::formatQuantity))
        assertEquals("0.000", parseQuantity("0", allowZero = true)?.let(::formatQuantity))
    }

    @Test
    fun `quantity parser rejects invalid precision signs and zero where positive is required`() {
        assertNull(parseQuantity("1.2345"))
        assertNull(parseQuantity("0"))
        assertNull(parseQuantity("-1", allowZero = true))
        assertNull(parseQuantity(""))
        assertNull(parseQuantity("abc"))
        assertNull(parseQuantity("1,2,3"))
        assertNull(parseQuantity("1,", allowZero = true))
        assertNull(parseQuantity("1.", allowZero = true))
    }

    @Test
    fun `rupiah formatting is Indonesian and negative is prefixed`() {
        assertEquals("Rp 73.500", formatRupiah(73_500))
        assertEquals("-Rp 31.500", formatRupiah(-31_500))
        assertEquals("Rp 3,2 jt", formatCompactRupiah(3_200_000))
        assertEquals("Rp 1,2 M", formatCompactRupiah(1_200_000_000))
        assertEquals("33.000", formatThousands(33_000))
    }
}
