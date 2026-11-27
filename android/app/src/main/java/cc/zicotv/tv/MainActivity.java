package cc.zicotv.tv;

import android.os.Bundle;
import android.os.Message;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

public class MainActivity extends BridgeActivity {

    /**
     * Bloquea los popup/popunder y los diálogos "abrir con…" (intents) que
     * disparan los reproductores de las fuentes externas incrustadas en el iframe.
     *
     * Capacitor configura el WebView con setJavaScriptCanOpenWindowsAutomatically(true)
     * y no gestiona onCreateWindow, así que cualquier window.open de la web embebida
     * acaba abriendo el navegador y saca al usuario del partido. Aquí activamos el
     * soporte de múltiples ventanas y rechazamos cada solicitud (onCreateWindow →
     * false). Mismo arreglo que app-zicotv; el iframe además va con sandbox.
     */
    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Bridge bridge = getBridge();
        WebView webView = bridge.getWebView();
        webView.getSettings().setSupportMultipleWindows(true);
        webView.setWebChromeClient(new BridgeWebChromeClient(bridge) {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                return false;
            }
        });
        webView.addJavascriptInterface(new TvBridge(webView), "ZicoTv");
    }

    /**
     * Toque en el centro del reproductor para el botón OK del mando.
     *
     * Los reproductores de las fuentes externas van en un iframe de otro origen:
     * no arrancan solos y sus botones solo responden a un toque o un clic, que
     * con un mando no hay forma de dar. La página llama a tapCenter() al pulsar
     * OK con un reproductor externo en pantalla, y aquí se simula un toque de
     * dedo en el centro, que es donde casi todos ponen su botón de reproducir.
     *
     * Se expone a todos los marcos del WebView (así funciona addJavascriptInterface),
     * por eso solo hace eso: un toque en el centro, sin parámetros.
     */
    static final class TvBridge {
        private final WebView webView;
        private long lastTap;

        TvBridge(WebView webView) {
            this.webView = webView;
        }

        @JavascriptInterface
        public void tapCenter() {
            long now = SystemClock.uptimeMillis();
            if (now - lastTap < 400) return; // un toque por pulsación, aunque se llame en bucle
            lastTap = now;
            webView.post(() -> {
                float x = webView.getWidth() / 2f;
                float y = webView.getHeight() / 2f;
                long t = SystemClock.uptimeMillis();
                MotionEvent down = MotionEvent.obtain(t, t, MotionEvent.ACTION_DOWN, x, y, 0);
                MotionEvent up = MotionEvent.obtain(t, t + 60, MotionEvent.ACTION_UP, x, y, 0);
                down.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                up.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                webView.dispatchTouchEvent(down);
                webView.dispatchTouchEvent(up);
                down.recycle();
                up.recycle();
            });
        }
    }
}
