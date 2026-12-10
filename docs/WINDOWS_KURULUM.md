# NeoDW Windows masaüstü sürümü: indirme ve kurulum

NeoDW'nin masaüstü sürümü, web uygulamasının aynısını internet ve sunucu
gerektirmeden Windows'ta yerel olarak çalıştırır. DICOM dosyaları yalnızca
bilgisayarınızda işlenir; uygulama hiçbir ağ isteği yapmaz (tüm http/https
istekleri kabuk tarafından engellenir).

> Araştırma amaçlıdır. Tıbbi cihaz değildir, klinik karar için kullanılmaz.

## 1. Hangi dosyayı indirmeliyim?

| Dosya | Ne işe yarar |
|---|---|
| `NeoDW-Setup-<sürüm>-x64.exe` | Kurulum sihirbazı. Başlat menüsü ve masaüstü kısayolu oluşturur, Denetim Masası'ndan kaldırılabilir. Önerilen seçenek. |
| `NeoDW-Portable-<sürüm>-x64.exe` | Kurulumsuz tek dosya. USB bellekten veya yönetici izni olmayan bilgisayarlarda çalıştırılır. İlk açılış birkaç saniye daha uzun sürer. |

Gereksinim: Windows 10 veya 11, 64 bit (x64), en az 8 GB RAM (büyük BT
serileri için 16 GB önerilir), WebGL destekleyen ekran kartı.

## 2. Dosyayı nereden alırım?

**A) GitHub Actions'tan (önerilen):**

1. GitHub'da depoyu açın: `afstudy20-gif/neodw` → **Actions** sekmesi.
2. Soldan **Desktop (Windows)** iş akışını seçin.
3. **Run workflow** düğmesiyle çalıştırın (ya da `desktop-v0.1.0` gibi bir
   etiket gönderildiğinde kendiliğinden çalışır).
4. Çalışma bitince sayfanın altındaki **Artifacts** bölümünden
   `NeoDW-windows-x64` dosyasını indirin ve zip'i açın. İçinde kurulum ve
   portable `.exe` dosyaları bulunur.

**B) Mac'te kendiniz üretmek için:**

```bash
npm install
```

```bash
npm run desktop:install
```

```bash
npm run desktop:dist:win
```

Çıktılar `desktop/release/` klasörüne yazılır. Bu dosyaları USB bellek veya
ağ paylaşımı ile Windows bilgisayara kopyalayın.

## 3. Kurulum

1. `NeoDW-Setup-<sürüm>-x64.exe` dosyasına çift tıklayın.
2. Uygulama kod imzalı olmadığı için Windows SmartScreen "Windows bilgisayarınızı
   korudu" uyarısı gösterebilir. **Ek bilgi** → **Yine de çalıştır** seçin.
   (Kurumsal bilgisayarlarda BT biriminin izin vermesi gerekebilir.)
3. Kurulum klasörünü seçin (varsayılan: kullanıcı klasörü, yönetici izni
   gerekmez) ve **Yükle** deyin.
4. Masaüstündeki veya Başlat menüsündeki **NeoDW** kısayolu ile açın.

Portable sürümde kurulum yoktur; `.exe` dosyasını istediğiniz klasöre koyup
çift tıklamanız yeterlidir.

## 4. Kullanım

1. Açılış ekranında ilgili modül kartında (BT, TAVI, Anjiyografi, Eko ...)
   **Klasör Aç** veya **Dosya Aç** düğmesine basın.
2. DICOM klasörünüzü seçin (CD/DVD, USB veya yerel disk). Dosyalar
   bilgisayardan dışarı çıkmaz.
3. Görünüm menüsünden (**View**) yakınlaştırma, tam ekran (F11) ve sorun
   giderme için geliştirici araçlarına (**Toggle Developer Tools**) ulaşılır.

## 5. Güncelleme ve kaldırma

- Güncelleme: yeni sürümün kurulum dosyasını çalıştırın; eski sürümün üzerine
  kurulur. Uygulama kendiliğinden güncellenmez (internet kullanmaz).
- Kaldırma: **Ayarlar → Uygulamalar → NeoDW → Kaldır**.

## 6. Sık karşılaşılan sorunlar

| Belirti | Çözüm |
|---|---|
| SmartScreen uyarısı | Bölüm 3, adım 2. İmzasız uygulamalarda beklenen davranıştır. |
| Boş veya siyah görüntü alanı | Ekran kartı sürücüsünü güncelleyin; uzak masaüstü (RDP) oturumlarında WebGL kısıtlı olabilir. |
| Büyük seride yavaşlık veya kapanma | Diğer uygulamaları kapatın; 16 GB RAM önerilir. |
| "Flow" gibi dış bağlantılar | Varsayılan tarayıcıda açılır; uygulamanın kendisi ağ kullanmaz. |

## Geliştiriciler için teknik not

- Kabuk: Electron (`desktop/main.cjs`). Uygulama `file://` yerine özel
  `app://neodw/` protokolünden sunulur; bu protokol
  `Cross-Origin-Opener-Policy: same-origin` ve
  `Cross-Origin-Embedder-Policy: require-corp` başlıklarını eklediği için
  `SharedArrayBuffer` ve çok iş parçacıklı WASM kod çözücüler web sürümündeki
  gibi çalışır.
- Masaüstü paketi `vite build --mode desktop` ile ayrı `dist-desktop/`
  klasörüne üretilir; web `dist/` ve servis çalışanı (PWA) etkilenmez.
- Komutlar: `npm run desktop:start` (Mac'te çalıştır), `npm run desktop:dist:win`
  (Windows NSIS + portable), `npm run desktop:dist:mac` (Mac `.app` klasörü).
- Uygulama kod imzalı değildir. SmartScreen uyarısını kaldırmak için bir
  Authenticode sertifikası alınıp electron-builder'a (`CSC_LINK`,
  `CSC_KEY_PASSWORD`) verilmelidir.
