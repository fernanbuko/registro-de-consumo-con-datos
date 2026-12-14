package com.fernanbuko.registroconsumo;

import android.content.Context;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

// Permite imprimir (o "Guardar como PDF") el reporte usando el sistema de impresión
// propio de Android — el WebView de la app no soporta window.print() de JavaScript
// por su cuenta, así que esto se dispara desde un botón que llama a este plugin.
//
// Se recibe el HTML del reporte y se carga en un WebView propio, invisible y aparte
// (no el de la app) para imprimirlo. Antes se imprimía directamente el WebView de la
// app (con el reporte mostrado dentro de un <iframe> encima de todo) y eso traía dos
// problemas que no se pudieron resolver con CSS: salía una hoja en blanco al
// principio (problema conocido de Chromium al imprimir un <iframe> anidado) y los
// saltos de página (para que cada hoja de la factura caiga en su propia página) no
// se respetaban. Imprimiendo un WebView aparte, con el reporte como su documento
// principal (no anidado), se evitan ambos problemas de raíz.
@CapacitorPlugin(name = "Imprimir")
public class ImprimirPlugin extends Plugin {
    // El WebView que se crea para imprimir queda pegado a la ventana (tiene que seguir
    // ahí mientras dura el trabajo de impresión), así que no se puede quitar apenas se
    // termina de pedir la impresión. En vez de ir acumulando uno por cada reporte
    // impreso, se guarda el último y se quita recién al crear el siguiente.
    private WebView webViewImpresionAnterior;

    @PluginMethod
    public void imprimir(PluginCall call) {
        String html = call.getString("html");
        getActivity().runOnUiThread(() -> {
            try {
                if (html != null && !html.isEmpty()) {
                    imprimirHTML(call, html);
                } else {
                    // Por si se llama sin el HTML del reporte: imprime lo que se vea
                    // en ese momento en el WebView de la app, como antes.
                    imprimirWebView(call, (WebView) getBridge().getWebView());
                }
            } catch (Exception e) {
                call.reject("No se pudo imprimir: " + e.getMessage());
            }
        });
    }

    private void imprimirHTML(PluginCall call, String html) {
        if (webViewImpresionAnterior != null) {
            ViewGroup padreAnterior = (ViewGroup) webViewImpresionAnterior.getParent();
            if (padreAnterior != null) padreAnterior.removeView(webViewImpresionAnterior);
            webViewImpresionAnterior = null;
        }
        WebView webView = new WebView(getActivity());
        webView.getSettings().setJavaScriptEnabled(true);
        // Ancho aproximado de una hoja A4 a 150dpi, para que el reporte se vea con las
        // proporciones de una hoja impresa (no las de la pantalla del celular). Se
        // agrega a la ventana pero fuera de la pantalla, para que nunca se vea —
        // tiene que seguir "adjunto" para que Android lo renderice correctamente.
        ViewGroup.LayoutParams params = new ViewGroup.LayoutParams(1240, 1754);
        webView.setLayoutParams(params);
        webView.setTranslationX(-20000f);
        ((ViewGroup) getActivity().getWindow().getDecorView()).addView(webView);
        webViewImpresionAnterior = webView;
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                imprimirWebView(call, view);
            }
        });
        webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    }

    private void imprimirWebView(PluginCall call, WebView webView) {
        try {
            PrintManager printManager = (PrintManager) getActivity().getSystemService(Context.PRINT_SERVICE);
            String nombreTrabajo = "Reporte de Consumo Eléctrico";
            // Se fija el tamaño A4 para que siempre se guarde/imprima en ese tamaño,
            // sin depender de lo que tenga configurado la impresora o el sistema.
            PrintAttributes attrs = new PrintAttributes.Builder()
                .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                .build();
            printManager.print(nombreTrabajo, webView.createPrintDocumentAdapter(nombreTrabajo), attrs);
            call.resolve();
        } catch (Exception e) {
            call.reject("No se pudo imprimir: " + e.getMessage());
        }
    }
}
