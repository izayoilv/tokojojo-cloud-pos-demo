package dev.hasino.tokojojo.stock.ui.navigation

import org.junit.Assert.assertEquals
import org.junit.Test

class AppKeysTest {
    @Test
    fun `home greeting uses the signed-in user name`() {
        assertEquals(
            "Beranda" to "Selamat pagi, Sari Owner",
            navTitle(HomeKey, userName = "Sari Owner"),
        )
        assertEquals(
            "Beranda" to "Selamat pagi, Budi Admin",
            navTitle(HomeKey, userName = "Budi Admin"),
        )
    }

    @Test
    fun `home greeting omits the name when unavailable`() {
        assertEquals("Beranda" to "Selamat pagi", navTitle(HomeKey))
        assertEquals("Beranda" to "Selamat pagi", navTitle(HomeKey, "   "))
        assertEquals("Beranda" to "Selamat pagi", navTitle(null, ""))
    }

    @Test
    fun `home greeting trims the session name`() {
        assertEquals(
            "Beranda" to "Selamat pagi, Agus Gudang",
            navTitle(HomeKey, "  Agus Gudang  "),
        )
    }

    @Test
    fun `non-home screens keep their fixed subtitles`() {
        assertEquals(
            "Stok" to "Cari dan periksa stok",
            navTitle(StockKey, "Sari Owner"),
        )
        assertEquals(
            "Lainnya" to "Akun dan pengaturan",
            navTitle(MoreKey, "Sari Owner"),
        )
    }
}
