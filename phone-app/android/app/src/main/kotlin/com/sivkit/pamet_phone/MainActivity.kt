package com.sivkit.pamet_phone

import android.graphics.Color
import com.sivkit.webview.SivkitWebActivity

/**
 * Android WebView host for Pamet Mobile built on [SivkitWebActivity].
 *
 * Serves bundled web assets on `https://localhost/` (preserving existing pairing
 * credentials in localStorage and IndexedDB offline cache across upgrades), handles
 * camera/file-picker permissions, safe-area/IME insets, and Android Back via SivkitNav.
 */
class MainActivity : SivkitWebActivity() {
    override val backgroundColor: Int = Color.parseColor("#121214")
}
