package com.niuniu.bapaimirror;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public class MainActivity extends Activity {
    private static final String HOST = "bapaimirror.local";
    private static final int REQ_FILE = 1001;
    private static final int REQ_DB = 1002;
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private int pickMode = REQ_FILE;
    private String pendingDbBase64 = null;
    private volatile boolean canGoBack = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setUserAgentString(s.getUserAgentString() + " BapaimirrorMobile/1.0");

        web.addJavascriptInterface(new Bridge(), "BapaimirrorBridge");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                Uri uri = req.getUrl();
                if (!HOST.equals(uri.getHost())) return null;
                String path = uri.getPath();
                if (path == null || path.equals("/") || path.isEmpty()) path = "/index.html";
                String asset = "www" + path;
                try {
                    InputStream in = getAssets().open(asset);
                    String ext = MimeTypeMap.getFileExtensionFromUrl(asset);
                    String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                    if ("wasm".equalsIgnoreCase(ext)) mime = "application/wasm";
                    else if ("woff2".equalsIgnoreCase(ext)) mime = "font/woff2";
                    if (mime == null) mime = "application/octet-stream";
                    WebResourceResponse resp = new WebResourceResponse(mime, null, in);
                    resp.setResponseHeaders(java.util.Collections.singletonMap("Access-Control-Allow-Origin", "*"));
                    return resp;
                } catch (Exception e) {
                    return new WebResourceResponse("text/plain", "UTF-8",
                            new java.io.ByteArrayInputStream("Not found".getBytes()));
                }
            }
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                if (!req.isForMainFrame()) return false;
                Uri u = req.getUrl();
                if (HOST.equals(u.getHost())) return false;
                try {
                    Intent out = new Intent(Intent.ACTION_VIEW, u);
                    startActivity(out);
                } catch (Exception ignored) { }
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                int req = pickMode;
                pickMode = REQ_FILE;
                String type = (req == REQ_DB) ? "*/*" : "video/*";
                Intent intent = makeChooserIntent(Intent.ACTION_OPEN_DOCUMENT, type);
                if (intent == null) intent = makeChooserIntent(Intent.ACTION_GET_CONTENT, type);
                if (intent == null && req != REQ_DB) intent = makeChooserIntent(Intent.ACTION_GET_CONTENT, "*/*");
                if (intent == null) {
                    cb.onReceiveValue(null);
                    fileCallback = null;
                    Toast.makeText(MainActivity.this, "无法打开系统文件选择器", Toast.LENGTH_SHORT).show();
                    return true;
                }
                try {
                    startActivityForResult(intent, req);
                } catch (Exception e) {
                    cb.onReceiveValue(null);
                    fileCallback = null;
                    Toast.makeText(MainActivity.this, "无法打开系统文件选择器，请检查是否安装了文件管理应用", Toast.LENGTH_SHORT).show();
                    return true;
                }
                return true;
            }
        });

        web.loadUrl("https://" + HOST + "/index.html");
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if ((requestCode == REQ_FILE || requestCode == REQ_DB) && fileCallback != null) {
            Uri uri = null;
            if (resultCode == RESULT_OK && data != null) {
                uri = data.getData();
                if (uri == null && data.getClipData() != null && data.getClipData().getItemCount() > 0) {
                    uri = data.getClipData().getItemAt(0).getUri();
                }
            }
            if (requestCode == REQ_DB && uri != null) {
                try (InputStream in = getContentResolver().openInputStream(uri)) {
                    java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
                    byte[] buf = new byte[8192]; int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    pendingDbBase64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
                } catch (Exception e) {
                    Toast.makeText(this, "读取备份文件失败", Toast.LENGTH_SHORT).show();
                }
            }
            fileCallback.onReceiveValue(uri == null ? null : new Uri[]{ uri });
            fileCallback = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (canGoBack) web.evaluateJavascript("window.appBack && window.appBack()", null);
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (web != null) web.destroy();
        super.onDestroy();
    }

    public class Bridge {
        @JavascriptInterface
        public void saveFile(String filename, String base64) {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                String safe = filename == null ? "bapaimirror.txt"
                        : filename.replaceAll("[\\\\/:*?\"<>|]", "_");
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safe);
                    values.put(MediaStore.Downloads.MIME_TYPE, guessMime(safe));
                    values.put(MediaStore.Downloads.RELATIVE_PATH,
                            Environment.DIRECTORY_DOWNLOADS + "/八拍镜");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new Exception("创建下载项失败");
                    try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                        out.write(bytes);
                    }
                    values.clear();
                    values.put(MediaStore.Downloads.IS_PENDING, 0);
                    getContentResolver().update(uri, values, null, null);
                } else {
                    File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null) dir = getFilesDir();
                    File outFile = new File(dir, safe);
                    try (FileOutputStream out = new FileOutputStream(outFile)) {
                        out.write(bytes);
                    }
                }
                runOnUiThread(() -> Toast.makeText(MainActivity.this,
                        "已保存到下载目录：" + safe, Toast.LENGTH_SHORT).show());
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this,
                        "保存失败：" + e.getMessage(), Toast.LENGTH_SHORT).show());
            }
        }

        @JavascriptInterface
        public void setCanGoBack(boolean v) { canGoBack = v; }

        @JavascriptInterface
        public void pickDb() {
            pickMode = REQ_DB;
            runOnUiThread(() -> web.evaluateJavascript("document.getElementById('dbFile').click()", null));
        }

        @JavascriptInterface
        public String takeDb() {
            String s = pendingDbBase64;
            pendingDbBase64 = null;
            return s;
        }

        @JavascriptInterface
        public String appVersion() { return "2.5.0"; }

        // 异步 HTTPS 请求（仅允许 B 站搜索接口），绕过 WebView 跨域限制
        @JavascriptInterface
        public void httpGetAsync(String url, String token) {
            new Thread(() -> {
                String body = fetchJson(url);
                String b64 = Base64.encodeToString(body.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
                String safeToken = token == null ? "" : token.replaceAll("[^a-zA-Z0-9]", "");
                runOnUiThread(() -> web.evaluateJavascript(
                        "window.__bridgeHttp && window.__bridgeHttp('" + safeToken + "','" + b64 + "')", null));
            }).start();
        }
    }

    private static String fetchJson(String url) {
        for (int attempt = 0; attempt < 3; attempt++) {
            HttpURLConnection conn = null;
            try {
                URL u = new URL(url);
                if (!"https".equals(u.getProtocol()) || !"api.bilibili.com".equals(u.getHost())) {
                    return "{\"__err\":\"域名不在白名单\"}";
                }
                conn = (HttpURLConnection) u.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(4000);
                conn.setInstanceFollowRedirects(true);
                conn.setRequestProperty("User-Agent",
                        "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36");
                conn.setRequestProperty("Referer", "https://search.bilibili.com/");
                conn.setRequestProperty("Accept", "application/json, text/plain, */*");
                int code = conn.getResponseCode();
                if (code == 412 && attempt < 2) {
                    Thread.sleep(220L * (attempt + 1));
                    continue;
                }
                if (code != 200) return "{\"__err\":\"HTTP " + code + "\",\"__code\":" + code + "}";
                StringBuilder sb = new StringBuilder();
                try (BufferedReader br = new BufferedReader(
                        new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                    char[] buf = new char[4096];
                    int n;
                    while ((n = br.read(buf)) > 0 && sb.length() < 262144) sb.append(buf, 0, n);
                }
                return sb.toString();
            } catch (Exception e) {
                if (attempt == 2) return "{\"__err\":\"" +
                        String.valueOf(e.getMessage()).replace("\\", " ").replace("\"", " ") + "\"}";
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        return "{\"__err\":\"网络请求未成功\"}";
    }

    private Intent makeChooserIntent(String action, String type) {
        try {
            Intent intent = new Intent(action);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType(type);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, false);
            if (getPackageManager().queryIntentActivities(intent, 0).isEmpty()) return null;
            return intent;
        } catch (Exception e) {
            return null;
        }
    }

    private static String guessMime(String name) {
        String ext = name.contains(".") ? name.substring(name.lastIndexOf('.') + 1).toLowerCase() : "";
        switch (ext) {
            case "png": return "image/png";
            case "jpg": case "jpeg": return "image/jpeg";
            case "csv": return "text/csv";
            case "html": return "text/html";
            case "db": return "application/octet-stream";
            default: return "text/plain";
        }
    }
}
