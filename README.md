# MadeİnTurkey Ai

Sohbet sitesi (public/index.html) + Node.js sunucusu (server.js).
API anahtarı sadece sunucuda durur (.env), tarayıcıya gitmez.

## Kurulum
1. Node.js 18 veya üstünü kur (nodejs.org)
2. Bu klasörde terminal aç:
   npm install
   npm start
3. Tarayıcıda aç: http://localhost:3000

## Anahtarlar (.env)
- GEMINI_API_KEY: Google AI Studio anahtarı (AQ... ile başlar). Modeller bununla çalışır.
- ANTHROPIC_API_KEY: İsteğe bağlı. Doldurursan "Claude Sonnet 5.5" modeli çalışır.
- .env dosyasını GitHub'a yükleme (.gitignore zaten engelliyor).

## Modeller
- MadeİnTurkey 1.2 ve 1.1: Gemini flash modeli
- MadeİnTurkey 1.2 Beta: Gemini pro modeli
- Claude Sonnet 5.5: sadece ANTHROPIC_API_KEY varsa
- Zeka seviyesi (düşük/orta/yüksek) yanıt uzunluğunu ve ayrıntısını değiştirir.

## Yayınlama
Render, Railway veya Vercel gibi bir servise yükle. Ortam değişkeni olarak
GEMINI_API_KEY ekle. Başlatma komutu: npm start

## Not
- Giriş/kayıt ve Google düğmesi şimdilik demo. Gerçek hesaplar için veritabanı ve Google Client ID gerekir.
- Bir hata olursa sohbette "Yanıt alınamadı: ..." mesajı çıkar, sebebi orada yazar.

## Kota hatası alırsan
Sunucu bir model çalışmazsa otomatik olarak sıradaki modeli dener. Hepsi kota hatası verirse Google AI Studio'da ücretsiz kotan kapalıdır: aistudio.google.com üzerinden faturalandırmayı aç ya da başka bir anahtar kullan. Belirli bir modeli zorlamak için .env dosyasına GEMINI_MODEL=model-adi yaz.

## Sağlayıcı sırası
Sıra: Groq (varsa her zaman ilk), OpenAI, Cerebras, OpenRouter, Gemini, Claude. Anahtarı dolu olan sağlayıcılar bu sırayla denenir; biri hata verirse sıradakine geçilir.

## Sorun giderme
Tarayıcıda http://localhost:3000/api/test adresini aç: her sağlayıcının (OpenAI, Gemini, Claude) çalışıp çalışmadığını ve hata sebebini yazar.

## Ücretsiz anahtarlar
- Groq: console.groq.com/keys (GROQ_API_KEY)
- Cerebras: cloud.cerebras.ai (CEREBRAS_API_KEY)
Sıra: OpenAI, Groq, Cerebras, Gemini, Claude. Biri çalışmazsa sıradakine geçer.

## Yönetici paneli
Adres: /admin (örn. http://localhost:3000/admin). Kullanıcı adı ve şifre .env içindeki ADMIN_USER / ADMIN_PASS. Yayına almadan önce şifreyi güçlü biriyle değiştir.
Üyeler ve istatistikler data/db.json dosyasında tutulur (bu klasörü silme/yedekle).

## Google ile giriş (gerçek)
1. console.cloud.google.com > yeni proje > APIs & Services > OAuth consent screen (External) doldur.
2. Credentials > Create credentials > OAuth client ID > Web application.
3. Authorized JavaScript origins: http://localhost:3000 ve yayındaki alan adın (https://siteadin.com).
4. Çıkan Client ID'yi .env içinde GOOGLE_CLIENT_ID= satırına yapıştır, sunucuyu yeniden başlat.
Client ID girilmezse Google düğmesi görünmez.

## Sayfalar
/p/hakkimizda, /p/gizlilik, /p/sartlar, /admin. Gizlilik ve Şartlar metinleri genel bir taslaktır; yayına almadan önce bir hukukçuya gösterip CONTACT_EMAIL'i doldur.

## Site ayarları (/admin)
Duyuru ve türü (bilgi/uyarı), günlük mesaj limiti, IP başına dakikalık istek sınırı, mesaj başına karakter sınırı, yapay zekâya ek bilgi, kayıt açma/kapama, bakım modu, istek kayıtlarını temizleme.

## Birden fazla Groq anahtarı
GROQ_API_KEY satırına anahtarları virgülle ayırarak yaz (anahtar1,anahtar2,...). Biri kota/hata verirse sıradaki anahtar denenir.

## Sürüm 2.0: yenilikler
- **Modeller**: `models.json` dosyasından okunur (MadeİnTurkey, Claude, GPT, Gemini, Grok, DeepSeek, Kimi, Meta, NVIDIA). Model eklemek/çıkarmak/planını değiştirmek için bu dosyayı düzenle (`tier`: Free, Pro, Ultra).
- **Planlar**: Pro için 3, Ultra için 8 reklam videosu izlenir; bitince plan `grantHours` (varsayılan 24 saat, /admin'den değişir) boyunca açılır. Kilit sunucuda da kontrol edilir.
- **Reklam videoları**: /admin > Reklam videoları. MP4/WebM yükle ya da https bağlantısı ver. Yüklenenler `data/ads` klasörüne gider (Render gibi servislerde disk silinebilir; kalıcı olması için bağlantı kullan).
- **Fotoğraf ve dosya**: Yazı alanındaki + ile görsel, metin ve kod dosyası eklenir; sürükle-bırak ve yapıştırma da çalışır. Görseller Groq'ta Llama 4 Scout/Maverick, ayrıca Gemini/OpenAI/Claude ile okunur. PDF/Word şimdilik okunmaz.
- **Model yönlendirme**: Şimdilik tüm modeller Groq üzerinden yanıtlar. `ANTHROPIC_API_KEY` eklersen `claude-*` modelleri doğrudan Claude'a gider.

## Sürüm 2.1
- **Sesli sohbet**: Yazı alanındaki dalga ikonu. Konuş, yapay zekâ sesle yanıtlasın, sonra seni yeniden dinlesin (Chrome/Edge/Safari gerekir, mikrofon izni ister).
- **Dosya oluşturma**: Yapay zekâ HTML, PDF, ZIP, CSV, kod vb. dosyaları indirilebilir kart olarak verir. PDF ve ZIP tarayıcıda hazırlanır (cdnjs'den html2pdf ve JSZip yüklenir, internet gerekir).
- **Logolar**: `public/logos/` klasöründeki Claude, OpenAI ve Gemini logoları. Değiştirmek için aynı adla dosya koy.
- Model listesi `models.json` içinde (yaklaşık 57 model, 11 grup).

## Sürüm 2.2
- **Geçici sohbet**: Üstteki kesik çizgili balon düğmesi. Açıkken konuşma geçmişe kaydedilmez.
- **Logolar**: Grok, DeepSeek, Kimi, Qwen, Mistral, Meta ve NVIDIA logoları `public/logos/` içinde.
- **Orca**: `.env` içine `ORCA_API_KEY` (virgülle birden fazla) ve `ORCA_BASE_URL` (OpenAI uyumlu adres, `/v1` ile biten) yaz; ikisi de doluysa Orca zincire girer.
