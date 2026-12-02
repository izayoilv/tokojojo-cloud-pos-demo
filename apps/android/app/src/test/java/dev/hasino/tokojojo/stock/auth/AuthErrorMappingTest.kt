package dev.hasino.tokojojo.stock.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthErrorMappingTest {
    @Test
    fun `maps every contract code to a sealed error`() {
        val expected =
            mapOf(
                "UNAUTHENTICATED" to AppError.Unauthenticated::class.java,
                "USER_DISABLED" to AppError.UserDisabled::class.java,
                "FORBIDDEN" to AppError.Forbidden::class.java,
                "RATE_LIMITED" to AppError.RateLimited::class.java,
                "DEVICE_PENDING" to AppError.DevicePending::class.java,
                "DEVICE_REVOKED" to AppError.DeviceRevoked::class.java,
                "INVALID_NONCE" to AppError.InvalidNonce::class.java,
                "CLOCK_SKEW" to AppError.ClockSkew::class.java,
                "INVALID_SIGNATURE" to AppError.InvalidSignature::class.java,
                "VALIDATION_FAILED" to AppError.ValidationFailed::class.java,
                "CONFLICT" to AppError.Conflict::class.java,
                "NOT_FOUND" to AppError.NotFound::class.java,
                "PENDING_APPROVAL" to AppError.PendingApproval::class.java,
            )
        expected.forEach { (code, type) ->
            assertEquals("code=$code", type, AppError.fromCode(code)::class.java)
        }
    }

    @Test
    fun `unknown codes map to a generic error`() {
        val error = AppError.fromCode("SOMETHING_NEW")
        assertTrue(error is AppError.Unknown)
        assertEquals("SOMETHING_NEW", (error as AppError.Unknown).code)
    }
}
