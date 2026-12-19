package dev.hasino.tokojojo.stock.ui.screens

import dev.hasino.tokojojo.stock.ui.TransferActionKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TransferActionButtonsTest {
    @Test
    fun `idle writable row enables both buttons without spinners`() {
        val state = transferActionButtonState(canWrite = true, submittingAction = null)

        assertTrue(state.completeEnabled)
        assertTrue(state.cancelEnabled)
        assertFalse(state.completeLoading)
        assertFalse(state.cancelLoading)
    }

    @Test
    fun `complete action shows spinner only on complete and disables both`() {
        val state = transferActionButtonState(canWrite = true, submittingAction = TransferActionKind.COMPLETE)

        assertEquals(false, state.completeEnabled)
        assertEquals(false, state.cancelEnabled)
        assertTrue(state.completeLoading)
        assertFalse(state.cancelLoading)
    }

    @Test
    fun `cancel action shows spinner only on cancel and disables both`() {
        val state = transferActionButtonState(canWrite = true, submittingAction = TransferActionKind.CANCEL)

        assertEquals(false, state.completeEnabled)
        assertEquals(false, state.cancelEnabled)
        assertFalse(state.completeLoading)
        assertTrue(state.cancelLoading)
    }

    @Test
    fun `read only row disables both buttons without spinners`() {
        val state = transferActionButtonState(canWrite = false, submittingAction = null)

        assertFalse(state.completeEnabled)
        assertFalse(state.cancelEnabled)
        assertFalse(state.completeLoading)
        assertFalse(state.cancelLoading)
    }
}
