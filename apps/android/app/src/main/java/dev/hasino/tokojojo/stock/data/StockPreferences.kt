package dev.hasino.tokojojo.stock.data

import android.content.Context

interface StockPreferences {
    fun themeMode(): ThemeMode?

    fun textSize(): TextSize?

    fun scannerSound(): Boolean? = null

    fun scannerVibrate(): Boolean? = null

    fun defaultLocation(): Location? = null

    fun biometricEnabled(): Boolean? = null

    fun lastUsername(): String? = null

    fun setThemeMode(mode: ThemeMode)

    fun setTextSize(size: TextSize)

    fun setScannerSound(enabled: Boolean) = Unit

    fun setScannerVibrate(enabled: Boolean) = Unit

    fun setDefaultLocation(location: Location) = Unit

    fun setBiometricEnabled(enabled: Boolean) = Unit

    fun setLastUsername(username: String) = Unit
}

object NoOpStockPreferences : StockPreferences {
    override fun themeMode(): ThemeMode? = null

    override fun textSize(): TextSize? = null

    override fun setThemeMode(mode: ThemeMode) = Unit

    override fun setTextSize(size: TextSize) = Unit
}

class SharedPreferencesStockPreferences(
    context: Context,
) : StockPreferences {
    private val preferences =
        context.applicationContext.getSharedPreferences(PREFERENCES_NAME, Context.MODE_PRIVATE)

    override fun themeMode(): ThemeMode? =
        preferences.getString(KEY_THEME, null)?.let { saved ->
            ThemeMode.entries.firstOrNull { it.name == saved }
        }

    override fun textSize(): TextSize? =
        preferences.getString(KEY_TEXT_SIZE, null)?.let { saved ->
            TextSize.entries.firstOrNull { it.name == saved }
        }

    override fun setThemeMode(mode: ThemeMode) {
        preferences.edit().putString(KEY_THEME, mode.name).commit()
    }

    override fun setTextSize(size: TextSize) {
        preferences.edit().putString(KEY_TEXT_SIZE, size.name).commit()
    }

    override fun scannerSound(): Boolean? =
        preferences.getBoolean(KEY_SCANNER_SOUND, true).takeIf { preferences.contains(KEY_SCANNER_SOUND) }

    override fun scannerVibrate(): Boolean? =
        preferences.getBoolean(KEY_SCANNER_VIBRATE, true).takeIf { preferences.contains(KEY_SCANNER_VIBRATE) }

    override fun defaultLocation(): Location? =
        preferences.getString(KEY_DEFAULT_LOCATION, null)?.let { saved ->
            Location.entries.firstOrNull { it.name == saved }
        }

    override fun biometricEnabled(): Boolean? = preferences.getBoolean(KEY_BIOMETRIC, false).takeIf { preferences.contains(KEY_BIOMETRIC) }

    override fun lastUsername(): String? = preferences.getString(KEY_LAST_USERNAME, null)

    override fun setScannerSound(enabled: Boolean) {
        preferences.edit().putBoolean(KEY_SCANNER_SOUND, enabled).commit()
    }

    override fun setScannerVibrate(enabled: Boolean) {
        preferences.edit().putBoolean(KEY_SCANNER_VIBRATE, enabled).commit()
    }

    override fun setDefaultLocation(location: Location) {
        preferences.edit().putString(KEY_DEFAULT_LOCATION, location.name).commit()
    }

    override fun setBiometricEnabled(enabled: Boolean) {
        preferences.edit().putBoolean(KEY_BIOMETRIC, enabled).commit()
    }

    override fun setLastUsername(username: String) {
        preferences.edit().putString(KEY_LAST_USERNAME, username).commit()
    }

    private companion object {
        const val PREFERENCES_NAME = "tokojojo_stock_preferences"
        const val KEY_THEME = "theme_mode"
        const val KEY_TEXT_SIZE = "text_size"
        const val KEY_SCANNER_SOUND = "scanner_sound"
        const val KEY_SCANNER_VIBRATE = "scanner_vibrate"
        const val KEY_DEFAULT_LOCATION = "default_location"
        const val KEY_BIOMETRIC = "biometric_enabled"
        const val KEY_LAST_USERNAME = "last_username"
    }
}
