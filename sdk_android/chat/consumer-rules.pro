# The page of the web look calls this by its name, and a web view shows a page only what has the annotation when the app runs.
-keepattributes RuntimeVisibleAnnotations
-keepclassmembers class dev.ziplogger.chat.ui.WebPanel$Bridge {
    @android.webkit.JavascriptInterface <methods>;
}
# Written down by name when Android puts the chat away, and read by name when it comes back.
-keepclassmembers enum dev.ziplogger.chat.ZipLoggerChatLook {
    public static **[] values();
    public static ** valueOf(java.lang.String);
}
