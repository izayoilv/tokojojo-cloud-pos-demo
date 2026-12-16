package dev.hasino.tokojojo.stock.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hasino.tokojojo.stock.data.StockDraft
import dev.hasino.tokojojo.stock.data.StockDraftOperation
import dev.hasino.tokojojo.stock.data.StockDraftState
import dev.hasino.tokojojo.stock.ui.components.TokoCard
import dev.hasino.tokojojo.stock.ui.theme.LocalTokoColors
import dev.hasino.tokojojo.stock.ui.theme.PlusJakarta

@Composable
fun DraftActions(
    operation: StockDraftOperation,
    drafts: List<StockDraft>,
    onResend: (String) -> Unit,
    onEdit: (String) -> Unit,
    onDiscard: (String) -> Unit,
) {
    val relevant =
        drafts.filter {
            it.operation == operation &&
                (it.state == StockDraftState.UNKNOWN_OUTCOME || it.state == StockDraftState.REJECTED)
        }
    if (relevant.isEmpty()) return

    var confirmDiscard by remember { mutableStateOf<StockDraft?>(null) }
    val label =
        when (operation) {
            StockDraftOperation.RECEIVE -> "penerimaan"
            StockDraftOperation.ADJUST -> "penyesuaian"
            StockDraftOperation.TRANSFER_CREATE -> "mutasi"
            StockDraftOperation.OPNAME_CREATE -> "opname"
        }

    relevant.forEach { draft ->
        TokoCard(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text =
                        if (draft.state == StockDraftState.UNKNOWN_OUTCOME) {
                            "Draft $label perlu dikirim ulang"
                        } else {
                            "Draft $label ditolak"
                        },
                    color = LocalTokoColors.current.ink,
                    fontFamily = PlusJakarta,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Bold,
                )
                Text(
                    text =
                        if (draft.state == StockDraftState.UNKNOWN_OUTCOME) {
                            "Server mungkin sudah menyimpan operasi ini. Kirim ulang data yang sama atau buang draft ini saja."
                        } else {
                            "Kode: ${draft.lastErrorCode ?: "VALIDATION_FAILED"}. Edit formulir untuk membuat key baru, atau buang draft ini."
                        },
                    color = LocalTokoColors.current.inkMuted,
                    fontFamily = PlusJakarta,
                    fontSize = 14.sp,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (draft.state == StockDraftState.UNKNOWN_OUTCOME) {
                        TextButton(onClick = { onResend(draft.localDraftId) }) {
                            Text("Kirim ulang", fontFamily = PlusJakarta)
                        }
                    } else {
                        TextButton(onClick = { onEdit(draft.localDraftId) }) {
                            Text("Edit", fontFamily = PlusJakarta)
                        }
                    }
                    TextButton(onClick = { confirmDiscard = draft }) {
                        Text("Buang", fontFamily = PlusJakarta)
                    }
                }
            }
        }
    }

    confirmDiscard?.let { draft ->
        AlertDialog(
            onDismissRequest = { confirmDiscard = null },
            title = { Text("Buang draft?") },
            text = {
                Text(
                    "Server mungkin sudah menyimpan operasi ini. Buang hanya draft ini; data yang sudah tersimpan di server tidak dihapus.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmDiscard = null
                        onDiscard(draft.localDraftId)
                    },
                ) {
                    Text("Buang draft")
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmDiscard = null }) {
                    Text("Batal")
                }
            },
        )
    }
}
