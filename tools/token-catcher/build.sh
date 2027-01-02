#!/usr/bin/env bash
# 构建 TokenCatcher.apk（Termux / Linux / GitHub Actions 通用）
# Termux 依赖：pkg install aapt apksigner dx zipalign openjdk-17
set -e
cd "$(dirname "$0")"

# android.jar：优先使用本机 Android SDK 的 platform jar，否则下载旧版兼容 jar
if [ -z "${ANDROID_JAR:-}" ] && [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME/platforms" ]; then
  ANDROID_JAR="$(find "$ANDROID_HOME/platforms" -name android.jar 2>/dev/null | sort -V | tail -n 1)"
fi
if [ -z "${ANDROID_JAR:-}" ] || [ ! -f "$ANDROID_JAR" ]; then
  ANDROID_JAR="$PWD/android.jar"
  [ -f "$ANDROID_JAR" ] || curl -sL -o "$ANDROID_JAR" \
    https://repo1.maven.org/maven2/com/google/android/android/4.1.1.4/android-4.1.1.4.jar
fi
echo "android.jar: $ANDROID_JAR"

# 固定 debug 签名：仓库里带 debug.keystore 就用它，否则本地生成
[ -f debug.keystore ] || keytool -genkeypair -keystore debug.keystore -alias mc \
  -keyalg RSA -keysize 2048 -validity 10000 -storepass android -keypass android \
  -dname "CN=MC, OU=Dev, O=MC, L=NA, ST=NA, C=CN"

rm -rf stubjar classes classes.dex classes.jar dexout base.apk aligned.apk TokenCatcher.apk
mkdir -p stubjar classes
javac -source 8 -target 8 -d stubjar stub/android/webkit/JavascriptInterface.java 2>/dev/null || true
javac -source 8 -target 8 -nowarn -classpath "$ANDROID_JAR:stubjar" \
  -d classes src/com/mc/catcher/MainActivity.java

# 旧 build-tools 只有 dx，新 build-tools 用 d8
if command -v d8 >/dev/null 2>&1; then
  jar cf classes.jar -C classes .
  mkdir -p dexout
  d8 --min-api 21 --lib "$ANDROID_JAR" --output dexout classes.jar
  cp dexout/classes.dex classes.dex
else
  dx --dex --min-sdk-version=21 --output=classes.dex classes/
fi
aapt package -f -M AndroidManifest.xml -I "$ANDROID_JAR" -F base.apk
aapt add base.apk classes.dex >/dev/null
zipalign -f 4 base.apk aligned.apk
apksigner sign --ks debug.keystore --ks-pass pass:android --key-pass pass:android \
  --out TokenCatcher.apk aligned.apk
echo "构建完成：$(ls -la TokenCatcher.apk | awk '{print $5}') 字节"