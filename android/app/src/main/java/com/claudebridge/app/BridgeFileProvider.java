package com.claudebridge.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * 极简只读文件 ContentProvider（项目 useAndroidX=false，不能用 androidx FileProvider）。
 * 把 cacheDir/openwith/<name> 暴露成 content:// URI，供「打开方式」(ACTION_VIEW) 把文件交给其他 app 读。
 * 只服务该子目录、防路径穿越、只读。manifest 里 exported=false + grantUriPermissions=true，
 * 靠 intent 的 FLAG_GRANT_READ_URI_PERMISSION 临时授权给被选中的 app。
 */
public class BridgeFileProvider extends ContentProvider {
    /** authority = 包名 + ".files"（清单里写的是 ${applicationId}.files）：带包名后缀的自编译包（如 .dev）与官方包
        装在同一台手机上时 authority 也不撞——撞了系统会拒装第二个。官方包仍是 com.claudebridge.app.files。 */
    public static String authority(android.content.Context ctx) { return ctx.getPackageName() + ".files"; }

    private File baseDir() {
        File d = new File(getContext().getCacheDir(), "openwith");
        d.mkdirs();
        return d;
    }

    private File resolve(Uri uri) throws FileNotFoundException {
        String name = uri.getLastPathSegment();
        if (name == null) throw new FileNotFoundException("no name");
        File base = baseDir();
        File f = new File(base, name);
        try {
            if (!f.getCanonicalPath().startsWith(base.getCanonicalPath() + File.separator)) throw new FileNotFoundException("traversal");
        } catch (Exception e) { throw new FileNotFoundException("bad path"); }
        if (!f.exists()) throw new FileNotFoundException("missing");
        return f;
    }

    @Override public boolean onCreate() { return true; }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        return ParcelFileDescriptor.open(resolve(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File f;
        try { f = resolve(uri); } catch (FileNotFoundException e) { return null; }
        String[] cols = projection != null ? projection : new String[]{ OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE };
        MatrixCursor c = new MatrixCursor(cols);
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) row[i] = f.getName();
            else if (OpenableColumns.SIZE.equals(cols[i])) row[i] = f.length();
            else row[i] = null;
        }
        c.addRow(row);
        return c;
    }

    // 按扩展名给 MIME：ACTION_VIEW/SEND 由 intent.setType 决定，但系统「设为壁纸」(getCropAndSetWallpaperIntent)
    // 是拿 ContentResolver.getType 判断「是不是图片」的，返回 null 会直接抛 IllegalArgumentException。
    @Override public String getType(Uri uri) {
        String name = uri.getLastPathSegment();
        int d = name == null ? -1 : name.lastIndexOf('.');
        if (d < 0) return null;
        return android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(d + 1).toLowerCase(java.util.Locale.ROOT));
    }
    @Override public Uri insert(Uri uri, ContentValues values) { return null; }
    @Override public int delete(Uri uri, String selection, String[] args) { return 0; }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { return 0; }
}
