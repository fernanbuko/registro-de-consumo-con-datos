package com.fernanbuko.registroconsumo;

import android.content.Context;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.webkit.WebView;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

// Permite imprimir (o "Guardar como PDF") lo que se ve ahora mismo en el WebView de la
// app, usando el sistema de impresión propio de Android — el WebView de la app no
// soporta window.print() de JavaScript por su cuenta, así que esto se dispara desde
// un botón que llama a este plugin en vez de depender de esa API del navegador.
@CapacitorPlugin(name = "Imprimir")
public class ImprimirPlugin extends Plugin {
    @PluginMethod
    public void imprimir(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            try {
                WebView webView = (WebView) getBridge().getWebView();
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
        });
    }
}
