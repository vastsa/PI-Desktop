import type { ChangelogEntry } from "./changelog.js";

export const trEntries: ChangelogEntry[] = [
  {
    version: "0.26.0",
    highlights: [
      "Desteklenen eklenti düzenleyicilerini ayrı bir pencereye taşıyıp değişikliklerinizi kaybetmeden yeniden panele yerleştirin.",
      "Bir eklenti temasını 15 saniye deneyin. Onaylamazsanız önceki tema otomatik olarak geri yüklenir.",
      "Başka bir yerel projedeki oturumun bağlantısını mesajınıza yapıştırarak konuşmadan bir alıntı paylaşın.",
      "Bir beceriyi yalnızca bir özel alt aracı için içe aktarmadan önce önizleyin. Diğer roller bu beceriyi devralmaz.",
      "Tam denetim yetkisi olan eşleştirilmiş bir tarayıcıdan modelleri yönetin, konuşma ve davranış ayarlarını değiştirin.",
      "Eşleştirilmiş bir tarayıcıdan daha fazlasını yapın: planları inceleyin, projeleri, zamanlanmış görevleri ve eklentileri yönetin, bilgisayarın yerleşik tarayıcısını kullanın.",
      "Tarayıcı ve uzak ana bilgisayar bağlantıları, uyku veya ağ değişikliği sonrasında kendiliğinden yeniden kurulur.",
      "Mesaj alanı boşken Alt+Enter (Mac'te Option+Enter) tuşlarına basarak kuyruktaki ilk normal mesajı gönderin.",
      "Uzak ana bilgisayarlar deneysel aşamadan çıktı: yenilenen Uzak Ana Bilgisayarlar ayarlarından şifreli RACP üzerinden başka bir PI-Desktop veya aiuo-host ile doğrudan eşleştirin.",
      "WebUI fare ile masaüstü yoğunluğunu korur, telefonda taslakları ve dokunma hareketlerini destekler; oturum görsellerini, LaTeX formüllerini, dipnotları ve sözdizimi vurgulu kodu işler.",
      "Alt+Space, Windows uygulamalarını yerelleştirilmiş ad, pinyin ve yürütülebilir dosya adıyla bulur; daha keskin simgeler, 64 sabit öğe ve Windows ile macOS'ta buzlu cam yüzeyi sunar.",
      "Desteklenen modellerde görsel boyutu, kalitesi, arka planı veya biçimini seçin; oluşturma ya da düzenleme başarısız olduğunda hassas bilgileri gizlenmiş sağlayıcı hata mesajlarını görün.",
      "Japonca arayüz ve sürüm notları için Ayarlar → Görünüm → Dil bölümünden 日本語 seçeneğini belirleyin; Japonca sistemlerde otomatik olarak seçilir.",
      "Çevirisi bulunan Oturum Uzmanı menüleri, bilgi kartları ve bağlı oturumlar uygulama dilini izler ve dil değiştirildiğinde anında güncellenir.",
      "Tam yerel çalışma alanlarında ilk 50 @ dosya eşleşmesinin ötesini kaydırarak veya Aşağı Ok tuşuyla tembel yükleyin; yalnızca resmi istemciye açık API anahtarları ve görsel indirme hataları için daha net bildirimler alın, paylaşılan Dosya Yöneticisi sekmeleri seçilene kadar etkinleşmesin.",
      "Mevcut bir proje klasörünü değiştirmek artık yineleme oluşturmaz, @ dosya tamamlama bir proje grubundaki tüm klasörleri dizinleyip arar ve oluşturulan görsel URL indirmeleri sistem, özel ve PAC proxy rotalarına uyar.",
    ],
  },
  {
    version: "0.25.2",
    date: "2026-12-27",
    highlights: [
      "Görevi göndermeden önce geçerli sohbeti özetlemek için /compact komutunun ardından isteğinizi yazın.",
      "Etkin eklentilerden sürümlü Session Experts çağırın: avatarları ve uzman ayrıntıları izin seçicisinin yanında görünür ve ilk ileti gönderildiğinde seçim kilitlenir.",
      "Agent ve PTC temel modlardır; Plan ve Goal birbirini dışlayan tek görev yuvasını paylaşır. /plan veya /goal yazın ya da + menüsünü kullanarak gönderilene kadar yalnızca bellekte kalan taslağın başına bir görev işareti sabitleyin.",
      "Sohbet geçmişiniz korunur. Özel modlar kaldırıldı. Önceki sürümde tamamlanmayan planlar ve hedefler sürdürülmeden arşivlenir.",
      "Geçerli sohbette yüklenmiş mesajları aramak için Mac’te Cmd+F, Windows ve Linux’ta Ctrl+F tuşlarına basın. Enter ve Shift+Enter ile sonuçlar arasında gezinin.",
      "Model seçicide bağlam boyutunu sürükleyerek ayarlanabilir her modelin sınırını 128K’ya kadar düşürün. Sıfırlamak için çift tıklayın.",
      "Düzenli raporları çalışma alanı ve modu eşleşen mevcut bir sohbete gönderin.",
      "Ayarlarda yapılandırılmış yapay zekâ hizmetlerini ad, hesap, URL veya model kimliğine göre arayın.",
      "Telefonunuzdan LAN WebUI oturum bağlamını açarak dalı, değiştirilen dosyaları ve görev ilerlemesini görüntüleyin.",
    ],
  },
  {
    version: "0.25.1",
    date: "2026-12-21",
    highlights: [
      "Arka plan Bash görevleri ve alt ajanlar, geçerli turu engellemeden turlar arasında çalışmaya devam eder ve sonuçları yeni bir turda otomatik olarak döner.",
      "Bir konuşma yeniden yazılırken arka plan çalışmasının durduğu doğrulanamazsa yeniden yazma artık hata vererek durur; sonuçlar gelmeye devam edebilecekken transkript kesilmez.",
      "Task, alt ajan ve arka plan görevi Durdur denetimleri TaskDock, ayrıntı görünümleri ve besteci arasında tek bir meşgul durumunu paylaşır; başarısız durdurma bildirimleri ilgili konuşmada kalır.",
      "Oturum bağlam kartları oturumlar arasında daha hızlı geçer, daha temiz yeniden boyutlanır, yalnızca yeni bağlam geldiğinde açılır ve yerleşim değişimleri daha yumuşaktır.",
      "Paketlenmiş Dosya Yöneticisi sola veya sağa kenar çubuğu yerleştirme ve Markdown önizlemeleri kazanır.",
      "Windows'ta bilgisayar kullanımı yükseltilmiş pencereleri bütünlük düzeyine göre tanır; aynı düzeydeki pencereler çalışırken daha yüksek bütünlüklü pencereler ve parola alanları korunur.",
      "Otomatik sıkıştırma, sıkıştırmaya karar vermeden önce beklenen sistem ve araç şeması güncellemelerini hesaba katar ve aşırı büyük istekleri önler.",
      "Windows artık uyumlu bir OpenSSH istemcisiyle SSH parola kimlik doğrulaması kullanarak bağlanabilir; uzak proje oluşturma, elle girilen yollar dahil reddedilen veya eksik dizinleri bağlantı hatalarından ayırt eder.",
      "Genel WebUI artık Ayarlar → Sistem altında ayrı olarak sunulur: bir parola belirleyin ve aynı makinedeki bir HTTPS ters proxy'yi gösterilen upstream adresine yönlendirin. Sabit bir alan adı veya IP gerekmez; LAN bağlantı noktası doğrudan adresini ve eşleştirme kontrollerini korur, reddedilen proxy isteklerini açıklar.",
      "Yerleşik Tarayıcı'da Öğe seç'i seçip bir öğeye tıklayarak HTML'ini geçerli taslağa ekleyin; göndermeden önce dosyayı gözden geçirin veya kaldırın, seçimi iptal etmek için Escape'e basın.",
      "Güvenilir eklentiler kendi sistem talimatlarını oturum, mod ve bağlam penceresi başına sabitleyebilir; bir oturumu geri yüklemek yetkilendirilmiş bölümleri yeniden kullanırken Desktop kurallarını veya diğer eklentilerin dinamik kancalarını sabitlemez.",
      "Yapay zekâ hatırlama etkinleştirildiğinde Resmî İyileştirmeler sınırlı bir kullanıcı ve proje bellek özeti ekleyebilir: özet sonraki bağlam denetim noktasına kadar turlar ve yeniden başlatmalar boyunca sabit kalır, hatırlama arka plan konuşmaları dahil güncel olguları okur ve yapay zekâ yazmaları ayrı bir açık onay olarak kalır.",
      "Dosya Yöneticisi'nin Oturum çıktıları görünümü kayıtlı sürümleri Git'ten bağımsız olarak dosya veya kullanıcı turuna göre gruplar: saklanan metni karşılaştırın, orijinali gösterin veya yeni bir kopya kaydedin; projesi olmayan konuşmalar da dahildir.",
      "Bir oturum turundaki yerel Bash komutları artık oluşturulan çıktılar için her çalıştırmaya özel bir PI_OUTPUT_DIR alır; Host, sınırlı dosya sürümlerini taslak, çalışma alanı değişiklikleri ve inceleme geri alma işleminden ayrı olarak saklar.",
      "Masaüstü konuşmaları etkin bir görev sırasında model ve düşünme düzeyini değiştirebilir: kaydedilen seçim bir sonraki normal model isteğinde uygulanır ve mevcut akışı ile yeniden denemelerini, başlamış araçları ve sonuçlarını, aynı konuşma ve turu korur.",
      "Besteci, model değişikliğinin kuyrukta mı olduğunu yoksa iletiminin mi başarısız veya bilinmiyor olduğunu gösterir; bir sonraki istekten önce biten görevler seçimi sonraki kullanıcı turu için korur, mevcut alt ajanlar kendi modellerini korur ve yerel Pi, uzak Host oturumları ve başsız çalışma zamanları mevcut yeteneklerini korur.",
      "Çalışma alanı okuma erişimi olan eklentiler, projenin kayıtlı klasörlerini değiştirmeden etkin yerel oturumun scratch dizinini keşfedebilir.",
      "Windows'ta sohbet bağlantıları ve görseller noktalama işaretlerinden önce yol ayırıcılarını korur; böylece .pi-desktop oturum dizinlerindeki dosyalar amaçlanan yolda açılır.",
      "Yanıt tipografi eksenleri artık bağımsızdır: Yanıt metni boyutu yapay zekâ yanıtını, içindeki kod bloklarını ve istem balonunu boyutlandırırken Arayüz metni boyutu yalnızca arayüzü değiştirir ve yanıt ile kod yazı tipi seçicileri arayüz yığınını devralmak yerine kendi metinlerini biçimlendirir. Yalnızca arayüz boyutu ayarlanmış bir kurulum, zaten gösterdiği transkript boyutunu korur; taşınabilir yedekler ve yapılandırma eşitleme artık yanıt boyutunu, yanıt yazı tipini ve tipografi ekseni işaretini de taşır.",
      "Paketlenmiş Dosya Yöneticisi 0.16.0'a güncellendi: Oturum çıktıları artık tümünü genişlet/tümünü daralt denetimiyle ağaç ve liste düzenlerini destekliyor; görünüm ortak çalışma alanı düzenini, oturum dizini yönlendirmesini ve önizleme yüzeylerini kullanıyor.",
      "LAN WebUI sohbetlerinde akıl yürütme düzeyi seçilebilir: modelin yanındaki düğmeye dokunup geçerli modelin desteklediği düzeylerden birini seçin; yeni sohbet sayfasında da seçilebilir ve sonraki tur hem telefonda hem Desktop'ta bunu kullanır.",
    ],
  },
  {
    version: "0.25.0",
    date: "2026-12-19",
    highlights: [
      "Bir görev çalışırken modeli veya düşünme düzeyini değiştirin: aynı turdaki bir sonraki model isteği, işi yeniden başlatmadan yeni seçiminizi kullanır.",
      "Zamanlanmış görevler; haftalık worktree temizliği, haftalık proje raporu ve günlük GitHub özeti gibi oluşturma formunu dolduran hazır şablonlar sunar.",
      "Kenar çubuğundaki Son oturumlar bölümünün alt kenarını sürükleyerek yüksekliğini ayarlayın. Yükseklik ve daraltma durumu hatırlanır; kaydırdıkça daha fazla oturum yüklenir.",
      "Yazma alanında Enter veya tıklama, bir klasörü kaldırılabilir kart olarak ekler; dosya ve klasör kartları taslak içinde kopyalanıp yapıştırılabilir.",
      "Zamanlanmış görevleri genel ayardan kapattıysanız güncellemeden sonra etkin görevler yeniden çalışır. Kenar çubuğunda gizlemek görevleri durdurmaz. Durdurmak istediğiniz görevleri tek tek duraklatın.",
      "Tüm sohbetler için pi-desktop, Codex tarzı sıkıştırma veya güvenilir bir eklentinin stratejisini seçin.",
      "Araç çağrılarını yalıtılmış bir betikte gruplamak için ileti kutusunda PTC’yi seçin veya /ptc-mode yazın. Her çağrıda izin ayarlarınız geçerlidir.",
      "Önbellek, çıktı ve model çağrılarını görmek için yanıtın kullanım bilgisinin üzerine gelin. Bağlam panelinde son istek, tur ve oturum arasında geçiş yapabilirsiniz.",
      "Ayarlar → Davranış bölümünden 7, 14 veya 30 gün boyunca etkin olmayan oturumları otomatik olarak arşivleyebilirsiniz. Çok sayıda oturum olduğunda kenar çubuğu daha akıcı güncellenir.",
      "Pencere donarsa uyarıda veya sistem tepsisi menüsünde “Arayüzü yeniden yükle” seçeneğini kullanabilirsiniz. Çalışan görevler kesintiye uğramaz.",
      "Yerel inceleme, kaydedilen farklarda kod sözdizimini açık veya koyu temaya uygun şekilde vurgular.",
      "Computer use artık Windows'ta UI Automation ile çalışıyor; erişilebilirlik eylemi sunmayan denetimlerde gerçek fare ve klavye girdisine geçiyor.",
      "Sohbetteki bir görsele tıklayınca sohbetin üzerinde bir ışık kutusunda açılır: o mesajın görselleri arasında gezinin, iki parmakla ya da yakınlaştırma düğmeleriyle yakınlaştırın, sürükleyerek veya tekerlekle kaydırın.",
      "Ajanlar ekran görüntülerini ve kaydedilen görselleri yalnızca dosyaya bağlantı vermek yerine sohbetin içinde gösterebilir.",
      "Oturum bağlam kartı yalnızca yeni bağlam geldiğinde, her ziyarette bir kez kendiliğinden açılır; eklentiler kartta kısa listeler gösterebilir.",
      "İş birliği listeleri tüm çalışan oturumlarını kaydırılabilir bir alanda erişilebilir tutar; üst oturum, alt işler sürerken bunu gösterir.",
      "Agent izinli özel modlar artık iş birliği mesajları gönderip alabilir.",
      "LAN WebUI tarayıcıları artık masaüstü oturumunun araç izinlerini izler; yeni eşleştirilen cihazlar araç isteklerine varsayılan olarak tek tek karar verebilir.",
      "MCP ayarları, çalışma alanında zaten 16 etkin sunucu olduğu için atlanan sunucuları işaretler; bağlanırken durdurulan eski bir sunucu artık açık bağlantı bırakmaz.",
      "Çok uzun sohbetler önce son bağlamı, eski geçmişi ise gerektiğinde yükleyerek daha hızlı açılır ve yarıda kalan bir kaydetmeden sonra sorunsuz toparlanır.",
      "Çalışma paneli tarayıcısı, araç çubuğu göründüğü anda geçerli sayfanın durumunu gösterir.",
      "Dock ve görev çubuğu artık okunmamış sayısı göstermez; görev sonuçları oturum kenar çubuğunda ve sistem bildirimlerinde görünür.",
      "Pi çalışma zamanı 1.10.0'a güncellendi: daha fazla geçici sağlayıcı hatası otomatik olarak yeniden denenir ve OpenRouter görsel modelleri her birinin sunulduğu uç noktayı kullanır.",
      "Modeli sunan OpenAI API ve ChatGPT hesaplarında GPT-6.3 Astra’yı seçin.",
      "Codemode betikleri, geçerli oturumda kullanılabilen araçları ve bağımsız değişkenleri api() ile sorgulayabilir.",
      "Eklentiler, özel arayüz kodu yüklemeden basit sohbet denetimlerini gösterebilir ve daha karmaşık bileşenleri yalnızca gerektiğinde yükleyebilir.",
    ],
  },
  {
    version: "0.24.0",
    date: "2026-11-24",
    highlights: [
      "Aynı yerel ağdaki bir telefon, tablet veya bilgisayarı eşleştirerek masaüstü sohbetlerine tarayıcıdan devam edin, projelere göz atın ve oturum modelini değiştirin.",
      "Güvenilen bir LAN WebUI cihazı, oturum izinlerini değiştirmeden kendi başlattığı görevlerdeki araç isteklerini tek tek onaylayabilir veya reddedebilir.",
      "LAN WebUI mesajlarına dosya ve görsel ekleyin. Gönderim başarısız olursa taslak korunur.",
      "LAN WebUI yeni bir sohbetle açılır ve sohbet ilk mesajla oluşturulur; son sohbetler ve projeler telefonda bir menü çekmecesinde, geniş tarayıcı pencerelerinde ise kenar çubuğunda yer alır.",
      "Dosya Yöneticisi bir kez açıldığında aynı projedeki diğer oturumlara da sekmesi eklenir. Sekmeyi kapatmak veya yan paneli açmak yalnızca geçerli oturumu etkiler.",
      "İleti alanında satır sonları artık fazladan boş satır veya görünmez karakter eklemiyor. Geri al, silinen son boş satırı geri getiriyor.",
      "/ menüsünden seçilen beceriler ileti alanında ayrı etiketler olarak görünür.",
      "Modlar ayarlarında yerleşik rolleri ve becerileri düzenleyin, özel ajan rollerini düzenleyin ve devredilen işleri rolün ihtiyaç duyduğu araç ve dosyalarla sınırlayın.",
      "Oturum bağlamı kartında alt ajanların durumunu ve kullanımını izleyin; sohbet ayarlarında Topoloji veya Tekil satırlar seçeneğini belirleyin.",
      "Uzun süren Bash komutları ilk beklemeden sonra kontrolü geri verir ve arka planda çalışmayı sürdürür; isteğe bağlı olarak sonucu bildirip boşta olan bir sohbeti devam ettirebilir.",
      "Dosya Yöneticisi'nden seçili metni ve dosya satırı referanslarını Composer'a gönderin, görsel dosyalarını görsel eki olarak yapıştırın.",
      "Eklentiler sol kenar çubuğuna orta alanda sayfa olarak açılan girişler ekleyebilir ve görünümleri genel, proje veya sohbet düzeyinde tanımlayabilir; aynı projedeki sohbetler arasında geçerken proje görünümleri yerinde kalır.",
      "Eski MCP sunucuları geçici HTTP+SSE hatalarından sonra yeniden bağlanır ve kullanılamaz durumda kalmaz.",
      "Sınırlı yürütme ve model yardımcıları sunan yalıtılmış Codemode betiklerini isteğe bağlı olarak etkinleştirin; varsayılan olarak kapalıdır.",
      "Özel Anthropic uyumlu modellerde imzasız düşünme bloklarının yeniden oynatılmasını etkinleştirin; etkin değilken mevcut sağlayıcı davranışı değişmez.",
      "Mistral uyumlu Chat Completions isteklerine desteklenmeyen OpenAI store alanı artık eklenmez.",
      "Son Kullanılanlar'daki proje etiketleri uzun başlıkların yanında yerini korur; yüksek yakınlaştırmada da projelere erişilebilir.",
      "Composer dosya ve satır referansları, görsel yapıştırma, sıkıştırma sonrası oturum kurtarma ve Windows/macOS pencere durumu iyileştirildi.",
      "Tek taraflı silme sonrası yapılandırma eşitleme, MCP yeniden bağlantıları, bozuk araç yolları ve çeşitli kenar çubuğu, model seçici ve eklenti paneli sorunları düzeltildi.",
    ],
  },
  {
    version: "0.23.0",
    date: "2026-11-19",
    highlights: [
      "OpenAI Fast modunu model başına açın ve öncelikli hizmet istemek için konuşmada /fast kullanın; bu, abonelik limitlerini daha hızlı tüketebilir veya token başına maliyeti artırabilir.",
      "Satır içi görselleştirmeler yeniden kullanılabilir grafik yardımcılarıyla daha hızlı yüklenir; başarısız betikler artık boş kartlar yerine düzeltmeye yardımcı olacak hatalar gösterir.",
      "MCP sunucularını seçili projenin klasöründe test edin; başarılı bir testten sonra proje oturumları boşta kalan başarısız bağlantıları kurtarabilir.",
      "Aracı çalışma zamanı yeniden oluşturulduğunda konuşma geçmişi, sağlayıcının akıl yürütme içeriğini ve Gemini işlev çağrısı imzalarını sonraki istek için korur.",
      "Elle veya otomatik bağlam sıkıştırması tamamlanır tamamlanmaz bağlam halkası sıkıştırılmış tahmini gösterir.",
      "Çince IME kullanırken eğik çizgi komutları, taslağı koruyarak metin girişinin tamamlanmasını bekler ve yinelenen eğik çizgiyi önler.",
      "Yeniden oluşturulan istemler, arşivleri yüklenen geçmişin dışında tamamlandığında en son yanıttan sonraki doğru konumlarında kalır.",
      "Eklenti pazarına kaydırdıkça yüklenen tek bir listede göz atın, önerilen, popüler, en yeni veya ada göre sıralayın ve her kategoride kaç eklentinin eşleştiğini görün; eklenti merkezine ulaşılamazsa son kaydedilen katalog kullanılır.",
      "Her eklenti artık iki dilli bir rafa yerleşiyor; pazar yeri Türkçe veya Çince okunuyor ve aynı kategoriyle filtreleniyor.",
      "Eklenti ayrıntıları artık yayıncıyı, README'yi ve güvenlik notlarını gösteriyor; katalog okunurken kayboluyorlardı.",
      "GPT-6.2 Sol ve GPT-6.2 Astra modellerini OpenAI, ChatGPT, GitHub Copilot, OpenCode ve bunları yayımlayan ağ geçitlerinde, yayımlanan sınır ve fiyatlarıyla seçin.",
      "Ayarlar artık geçerli sayfanın üzerinde bir iletişim kutusu olarak açılıyor, kenar çubuğu Yeni görev, Zamanlanmış ve Eklenti pazarını en üste taşıyor ve kısa bir başlangıç rehberi model eklemenize ve eklenti başlatıcı kısayolunu öğrenmenize yardımcı oluyor.",
      "Ayarlar → Görünüm → Kenar çubuğu modülleri bölümünden hangi kenar çubuğu modüllerinin görüneceğini seçin: Yeni görev, Zamanlanmış, Eklenti pazarı, sabitlenmiş oturumlar, Oturumlar, Projeler, araç çubuğu düğmeleri ve sürüm.",
      "Kenar çubuğundaki Oturumlar bölümü artık Son: sabitlenmemiş tüm konuşmalar en yeniden başlayarak listelenir ve Daha fazla yükle ile genişler; boş ana sayfa başlığı da proje değiştirmek için bir açılır ok gösterir.",
    ],
  },
  {
    version: "0.22.0",
    date: "2026-11-08",
    highlights: [
      "Pi 1.5 aracı motorunu kullanın ve kullanım alanlarında tur ile oturum maliyetlerini inceleyin.",
      "Daha güvenli bağlam sıkıştırma, görüntü işleme ve araç yürütmeyle uzun konuşmaları kararlı tutun.",
      "Proje düzenini ve zamanlanmış görev düzenleyicilerini güvenilir biçimde kurtarın; MCP yapılandırmalarını seçili projeye kaydedin.",
      "Açık izinler ve görünür imleçle bilgisayar kullanımı üzerinden masaüstü uygulamalarını aracıya kontrol ettirin.",
      "Yüklü uygulamaları ve eklenti komutlarını tek, gruplandırılmış başlatıcıdan açın; sık kullandıklarınızı sabitleyin.",
      "Tamamlanan etkinlikleri daraltın; eski geçmiş yüklenirken en yeni iletilere daha akıcı biçimde dönün.",
      "Klasörleri Composer'a dizin referansları olarak yapıştırın ve dizin bağlantılarını doğrudan dosya yöneticisinde açın.",
      "Yeniden tasarlanan iki panelli model seçicisinde model seçin ve sağlayıcı ayarlarına doğrudan geçin.",
      "@agent etiketiyle bir istemi adlandırılmış bir alt ajana yönlendirin.",
    ],
  },
  {
    version: "0.21.0",
    date: "2026-10-24",
    highlights: [
      "README önizlemeleri dahil Mermaid diyagramlarını SVG metni olarak kopyalayın veya bağımsız SVG dosyaları olarak dışa aktarın.",
      "Her turun ve tüm konuşmanın maliyetini bağlam denetçisinde ve tur kullanım kapsülünde görün; abonelik kullanımı kullandıkça öde harcamasından ayrı gösterilir.",
      "Kendi videonuzu başlangıç animasyonu olarak kullanın: \"startup\" klasörüne bir video bırakın, oynatma bitince arayüz yavaşça belirir.",
      "Eklentiler, etkin oturumu değiştirmeden kayıtlı projeleri ve klasörlerini listeleyebilir.",
      "Daha güvenli araç çağrısı doğrulaması ve geçmiş yeniden oynatımı için Pi 1.3.0 motoruna geçin.",
      "Konuşmalarda etkileşimli, korumalı kartlar görmek için Ayarlar → AI bölümünde isteğe bağlı satır içi görselleştirmeleri açın.",
      "Çalışma paneli gizliyken, başka oturum seçiliyken veya arayüz yenilenirken oturumun tarayıcı sayfaları kullanılabilir kalır.",
      "Konuşma görünümünü seçin, tur etkinliğini tutarlı biçimde açın ve her turun token kullanımını inceleyin.",
      "Konuşmanın üzerinde proje yolunu görün ve başlığı yerinde yeniden adlandırın.",
      "Oturum değiştirirken görev paneli daraltılmış kalır; uzun konuşmalardaki okuma aralığı ek yükleme işlemi olmadan geri yüklenir.",
      "Açıkça ayarlanan model düşünme seçenekleri korunur ve resmi DeepSeek uç noktalarına düşünme düzeyi doğru gönderilir.",
      "Yüklü eklentiler kendiliğinden dolan bir kart ızgarasında görünür; her kartta net bir eylem ile güven, güncelleme ve kapsam durumu yer alır.",
      "Mağaza eklentilerinin herkese açık puanlarını ve değerlendirmelerini okuyun, yazmak için eklenti merkezini açın — masaüstü uygulaması hiçbir zaman oturum açmaz.",
      "Uzun Bash komutları tur bittikten sonra arka plan görevleri olarak çalışmaya devam eder; çıktıları daha sonra inceleyebilirsiniz.",
      "Aynı projedeki paralel konuşmalar birbirinden yalıtılmış Git worktree'lerinde çalışır.",
      "Todo listesini Composer'ın yanında sabit tutun, gerektiğinde tamamını açın.",
      "Yalnızca geçerli oturumun başlattığı arka plan görevleri görünür; oturum silindiğinde görevleri de durdurulur.",
      "Todo listesi ile arka plan görevleri Composer'ın üzerinde tek bir paneli paylaşır: sekmeler, yeni görev rozeti ve tek bir daraltma.",
      "Yürütülen adımı bir bakışta görün: metninin üzerinden bir ışık geçer, tamamlanan satırlar ise sade üstü çizili metin olarak kalır.",
      "Bash komutları ve akıl yürütme konuşmada ayrı satırlarda gösterilir.",
      "Daraltılmış gruplar dâhil, proje başlıklarında devam eden etkinliği görün; sayaç rozeti ve etkinlik şeridini ayrı ayrı ayarlayın.",
      "Kenar çubuğundaki bağlam alt menülerinden proje ve oturum ayrıntılarını kopyalayın.",
      "@ önerilerinde dosyaları tam göreli yollarıyla bulun.",
      "Uzun bir konuşmaya geri döndüğünüzde aynı okuma konumunu koruyun.",
      "Arşivlenmiş projeleri kenar çubuğundan yeniden açın.",
      "Yerel HTML çıktılarını oluşturan oturumun içinde açın.",
      "Geniş Markdown tablolarını sohbet düzenini bozmadan kaydırın.",
      "Bir araç aşırı büyük bir görsel döndürse bile konuşmayı kullanmaya devam edin.",
    ],
  },
  {
    "version": "0.20.1",
    "date": "2026-10-13",
    "highlights": [
      "Özel uç noktaları API anahtarı olmadan yapılandırın; bu modda isteklerle kimlik doğrulama bilgisi gönderilmez.",
      "Yerleşik tarayıcıda proje klasörünün dışındaki yerel dosyaları açın; web sayfaları proje dosyalarıyla sınırlı kalır.",
      "Bağlam kullanım panelinde sağlayıcı bekleme, akışlı model yanıtı ve üst düzey araç sürelerini ayrı ayrı, toplam süre ve oranlarıyla görün.",
      "Durdurulan tur tamamen sonuçlanana kadar sonraki tur bekler; böylece işler üst üste binmez.",
      "Windows taşınabilir ZIP'i artık güncelleme akışını içeriyor; kurulu kopyalar güncellemeleri bulup indirebilir.",
      "Eklentiler fetch'in desteklediği yönlendirme modlarını sorgulayabilir ve yönlendirmeyi izlemeden incelemeyi veya reddetmeyi seçebilir; mevcut fetch çağrıları varsayılan olarak yönlendirmeleri izlemeyi sürdürür.",
      "Uzun metin sıkıştırma ve model yanıt hızı tahminleri daha doğrudur; kesilen akışlarda mevcut yedek yöntem korunur.",
      "Metin seçimi açılır katmanların üzerinden sürüklerken kesintisiz kalır.",
      "Kenar çubuğunun altındaki satırlardan açılan proje menüleri görünür kalır.",
      "Windows eski yedekleri kaldırırken yükleme kilidini korur.",
    ],
  },
  {
    "version": "0.19.1",
    "date": "2026-10-13",
    "highlights": [
      "Özel moda döndüğünüzde geçerli bir taslak olmasa bile kayıtlı özel proxy adresiniz geri yüklenir.",
      "Tarayıcı yanıt vermediğinde işlemler zaman aşımına uğrayıp kurtarılır; araç çağrıları süresiz beklemez.",
    ],
  },
  {
    "version": "0.19.0",
    "date": "2026-10-13",
    "highlights": [
      "Ana sayfadan SSH çalışma alanı projeleri oluşturun, ayrı bir iletişim kutusunda uzak klasörleri gezinin ve her ana makine için bir SSH kimliği seçin.",
      "Bir projeye uygun klasörler ekleyip kaldırın; mevcut sohbetler özgün çalışma alanlarında kalır.",
      "Seçili ayarları cihazlar arasında eşitleyin, proje listelerini ise her cihazda yerel tutun.",
      "Eşleştirilmiş uzak Host'lar doğrulanmış SSH kurulumu üzerinden güncel masaüstü sürümüne otomatik güncellenip aynı yerde yeniden bağlanır.",
      "Ayarlar'dan yerleşik Skill'leri etkinleştirin, devre dışı bırakın veya uygulamayla gelen varsayılanları geri yükleyin.",
      "Güncelleme kartında indirme ilerlemesini görün, indirmeyi iptal edin veya yeniden deneyin.",
      "Ağ modları arasında geçerken özel proxy ayarlarınız korunur.",
      "Bir mesajı silmek canlı AI çıktısını ve konuşmanın geri kalanını silmez.",
      "Tarayıcı ekran görüntüsü yakalama takıldığında kurtarılır ve sayfanın kilitlenmesi önlenir.",
      "Yerleşik model kataloğu yeni modeller ve güncel yetenek bilgileriyle yenilendi.",
      "AskTool soruları için net bir uzunluk sınırı vardır; fazla uzun sorular kart açılmadan reddedilir.",
    ],
  },
  {
    "version": "0.18.0",
    "date": "2026-10-09",
    "highlights": [
      "Ana sayfadan SSH çalışma alanı projeleri oluşturup adlandırın; klasörleri ayrı bir iletişim kutusunda seçin, model istekleri ve kimlik bilgileri bilgisayarınızda kalsın.",
      "TypeSafe Jev sınıflandırıcısını Hizmet Ekle'den kurun ve kaydetmeden önce API anahtarını doğrulayın.",
      "Bulut eşitlemesi paketlenmiş sürümün ayarlarında kullanılabilir ve deneysel olarak işaretlenir. Proje listeleri her cihazda yerel olarak kalır.",
      "Yerelleştirilmiş açıklamalar ve anahtar kurulumundan sonra model keşfiyle eklenti kaynaklı API anahtarlı hizmetleri ekleyin.",
      "İzin verilen eklenti işlemleri Composer taslağını dönüştürebilir ve geri alınabilir; istem iyileştirme artık isteğe bağlı bir eklentide sunulur.",
      "Yanıt görünür kalsın diye araç ayrıntıları siz açana kadar kapalı kalır.",
      "Geçmiş AskTool soru ve yanıtlarını düzenli bir Soru-Cevap kartında inceleyin.",
      "İsteğe bağlı bir eklentiyle oturum başlığı oluşturun; ilk istem yedek başlık olarak kalır ve elle yeniden adlandırmalar önceliklidir.",
      "Göreli bağlantılar ve satır başvuruları dahil yerel Markdown dosya bağlantılarını sohbetten yerleşik Dosya Yöneticisi'nde açın.",
      "Composer'ın model listesi artık yapılandırılmış bağlam penceresi sınırlarını gösterir.",
      "Eklentiler ağ yönlendirmelerini inceleyebilir veya reddedebilir; mevcut fetch çağrıları varsayılan olarak yönlendirmeleri izlemeyi sürdürür.",
      "Çalışan bir alt ajanı kartından veya ayrıntı panelinden ya da geçerli oturumdaki tüm alt ajanları koordinatörü durdurmadan durdurabilirsiniz.",
      "Bağlam kullanımı panelinde toplam oturum süresini, birikimli model yanıt süresini ve oturum içindeki payını görün.",
      "Masaüstü sürümünün gerisinde kalan eşleştirilmiş bir uzak Host artık aynı doğrulanmış SSH kurulumuyla kendini günceller ve yerinde yeniden eşleştirilir.",
    ],
  },
  {
    "version": "0.17.0",
    "date": "2026-10-07",
    "highlights": [
      "Yazarken görsel eklerini yerinde tutun, gönderdiğiniz görselleri de sohbet içinde önizleyin.",
      "Konuşma referanslarını okunabilir etiketler olarak görün ve bağlantılı oturumu doğrudan açın.",
      "Her istemin kullanabileceği MCP sunucularını ve araçlarını seçin.",
      "Model seçicisinden son kullandığınız modellere hızla dönün.",
      "Oturum açmış ChatGPT hesabınızla görsel üretin ve düzenleyin.",
      "Eklenti sağlayıcıları artık OAuth ile kimlik doğrulayabilir.",
      "İstediğiniz Skill'i bulmak için ad alanlı eğik çizgi komutlarını kullanın.",
      "Genişletilmiş Todo listesinde bir kontrol listesinin tüm maddelerini inceleyin.",
      "Modelleri, Skill'leri ve MCP sunucularını ilgili Ayarlar sayfalarından içe aktarın.",
      "Sağlayıcı ve pazar yeri isteklerinde sistem proxy'sini kullanın.",
      "Büyük araç çıktılarını sayfalayıp aktarım çizimini hızlandırarak sohbeti akıcı tutun.",
      "Bir eklenti paneli hiç yüklenmezse hata durumu açıkça gösterilir.",
    ],
  },
  {
    "version": "0.16.1",
    "date": "2026-10-04",
    "highlights": [
      "Ayarlar'dan özel bir veri konumu seçin, doğrulanmış soğuk taşımayı izleyin ve yalnızca yeniden oluşturulabilir önbellekleri temizleyin.",
      "Zamanlanmış görevler aralık temposunda çalışabilir: görev kurulduktan sonra 5 dakikadan 24 saate kadar.",
      "Zamanlanmış sayfası görev listesini seçili görevle birlikte sunar: son sonucu, sonraki çalışmayı, talimatı ve çalışma geçmişini.",
      "Bir çalışmanın konuşmasında görevine ve çalışmasına dönen bir satır bulunur ve her görev bir çalışmanın yeni konuşma mı açacağını yoksa mevcut konuşmayı mı sürdüreceğini seçer.",
      "Composer'a bir pi-desktop://session/<id> bağlantısı yapıştırın ve bir konuşmayı başka bir tura devredin.",
      "Sohbetten, çalışma panelinden ve paketlenmiş dosya yöneticisinden path:line dosya başvurularını açın ve doğrudan o satıra gidin.",
      "Gerçek bir dosya yoluna çözümlenen satır içi kod artık tıklanabilir bir bağlantıdır; diğer satır içi kodlar ve kod blokları sade kalır.",
      "Her MCP sunucusu kendi bağlantı zaman aşımını (1-600 saniye) ayarlayabilir; temizlemek varsayılan değeri geri getirir.",
      "Okumalar PNG, JPEG, GIF ve WebP dosyalarını görsel olarak döndürür ve MCP ile eklenti araçlarından gelen görsel sonuçlar görme modellerine görsel bloğu olarak ulaşır.",
      "Sohbet modeli sınırları ve yetenekleri artık models.dev üzerinden geliyor ve kendi sabitlediğiniz bağlam penceresinin üzerine artık yazılmıyor.",
      "Otomatik sıkıştırma okunabilir bir oturumu korur: eksik bir plan çalışma alanı artık turu sonlandırmıyor.",
      "Ajan çalışma zamanı, sağlayıcı, OAuth ve güvenilen uzantı davranışını koruyarak Pi 1.0.1 hattına geçiyor.",
      "Kullanıcı MCP araçları artık Sor ve Düzenlemeleri kabul et modlarında onay ister; Otomatik bunları istem göstermeden çalıştırmaya devam eder.",
      "Uzun oturumlar harici MCP istemcileri için kullanılabilir kalır: oturum okuması yanıtı kesmek yerine sıkıştırma üst verisini sınırlar.",
      "Yanıtlar akarken uzun sohbetler akıcı kalır; dikey atlama olmaz ve iç içe listelerde başıboş imleç satırı görünmez.",
      "Bir oturum dosyasının kopyaları veya yedekleri artık ikinci bir konuşma olarak görünmüyor.",
      "Çok klasörlü bir grup içindeki projeyi silmek ve hâlâ sohbetleri bulunan bir klasörü ayırmak artık güvenle çalışıyor.",
      "Kapalı bir proje grubuna ait klasörü seçmek, kopya oluşturmak yerine o grubu yeniden açar.",
      "Konuşma taslağındaki bir çizgiye tıklamak, dibe geri dönmek yerine o tura kaydırır.",
      "Oturum değiştirmeden hemen önce gönderilen bir istem, geri döndüğünüzde artık iki kez görünmüyor.",
      "Soru kartları kompakt ve ana bilgisayar üzerinden sonuçlanıyor: yanıtlar ajana ulaşıyor, gönder düğmesi toparlanıyor ve yanıtlanmış kart geri gelmiyor.",
      "Tarayıcı ve dosya yöneticisi gibi sabitlenmiş eklenti görünümleri proje iletişim kutuları ve uzantı istemleri açıkken gizleniyor ve Dock'tan başlatılan eklentiler npm'i yeniden bulabiliyor.",
      "Güncelleme bildirimini kapatmak hatırlanıyor ve o sürümün indirmesini iptal ediyor, böylece çıkışta kurulamıyor.",
      "Zamanlanmış çalışma dökümleri oturum listesinin, hızlı geçiş aracının ve sistem tepsisinin dışında kalıyor.",
      "Emekliye ayrılmış veya iptal edilmiş modeller canlı hizmet panelinin dışında kalırken kayıtlı bağlamalarınız ve geçersiz kılmalarınız düzenlenebilir kalıyor.",
      "İsteğe bağlı araçlar oturum boyunca kullanılabilir kalır ve araç bildirimleri hesap başına bir kez gönderilir, böylece araç aramaları istek önekini geçersiz kılmaz.",
      "Uygulama kökünü bir seviye derine çözen paylaşılan parçaların neden olduğu açılıştaki siyah pencere düzeltildi.",
      "Üretim bağımlılıkları artık yamalanmış brace-expansion ve js-yaml sürümlerini çözümlüyor.",
    ],
  },

  {
    "version": "0.16.0",
    "date": "2026-10-02",
    "highlights": [
      "Canlı Ses artık herkesin kullanımına açık ve görüşmeler geçerli oturumda başlıyor.",
      "Yerel hizmet yeniden başlatılsa bile bağlayıcı durumunu koruyan oturum bazlı kontrol listesi eklendi.",
      "Tek seferlik bildirimler artık engelleyici iletişim kutuları yerine ortak toast yığınında gösteriliyor.",
      "Model listeleri resmi sağlayıcı üst verileriyle eşleşir; aktarma hizmetleri ve model adları doğru kalır.",
      "Canlı Ses görüşme çubuğunu masaüstü bileşeni olarak sabitleyin ve bağlı oturumun açık sorusunu sesle yanıtlayın.",
      "Bir çalışma oturumuna bağlı Canlı Ses görüşmesi beklediği soruyu, izni veya planı gösterir ve o oturumu açan bir eylem sunar.",
      "Eklentiler son haline gelmiş yedi arayüz yuvasını doldurabilir ve kendi katmanlı iletişim kutularını çizebilir.",
      "Eklentiler Composer taslağını okuyup yeniden yazabilir ve kurulum sırasında tüm ana bilgisayarlara ağ erişimi talep edebilir.",
      "Güvenilen bir uzantı iptal edildiğinde SDK komutları, araç güncellemeleri, alt süreçleri ve kuyruktaki istemleri kaldırılır; başlatma, kapatma ve bildirim işleyicilerinin beklemeleri artık sınırlı.",
      "Büyük alt ajan taslak çıktısını diske aktarın ve turu başarısız kılmak yerine sürdürme ipuçları gösterin.",
      "Bir alt ajanı sürdürmek artık başka bir tanımın özel model bağlamasını seçmiyor ve iptal edilen devretme izinleri sonraki turda geçerli oluyor.",
      "Alt ajan topoloji kartları ve canlı süreç satırları artık ana sohbetin genişliğini izliyor.",
      "GitHub Copilot hesabındaki Claude modelleri eksik Authorization başlığıyla başarısız olmak yerine Bearer belirteciyle kimlik doğruluyor.",
      "Google Gemini sağlayıcı satırları yeniden istek gönderiyor (issue #1072).",
      "Bir sağlayıcı silindiğinde ona bağlı görsel oluşturma varsayılanı da kaldırılır.",
      "OpenAI Codex OAuth modelleri sağlayıcı tarafından barındırılan yerel web aramasını seçebilir.",
      "Barındırılan web aramasının eksiksiz bir yeniden oynatma ve tahmin sözleşmesi var; sözleşme değişikliğinden önce yazılan geçmişler de kullanılabilir kalıyor.",
      "Bir Codex arka ucunun önünde duran ağ geçidinde sıkıştırma yeniden çalışıyor.",
      "Tek tek Markdown tablolarını kopyalayın, CSV olarak indirin veya okumak için genişletin.",
      "Sohbetteki dosya başvurularını proje kökleri içindeki tam yollarda açın ve kullanıcı mesajı bağlantılarını seçilebilir ve kopyalanabilir tutun.",
      "Composer akıl yürütme kaydırıcısı tıklanan veya klavyeyle seçilen seviyelere akıcı biçimde geçiyor, sürüklemeyi izliyor ve artık dolu rayını ve üzerine gelme vurgularını tutarlı biçimde boyuyor.",
      "Uzun sohbetleri akış sırasında duyarlı tutun ve her ana bilgisayar istek yuvasını gerçek zaman bütçesi içinde serbest bırakın.",
      "MCP bağlantılarını güvenilir tutun: streamable-HTTP yanıtları SSE akışı kapanmadan önce geliyor ve OAuth veren yolları ile kaynak kapsamları korunuyor.",
      "Eski modellerin Edit'e hâlâ gönderdiği eski old_string/new_string araç biçimini kabul edin.",
      "Pencere alt sınırını çalışma alanıyla sınırlı 800×560 değerine indirin ve Windows çerçevesiz kenarını kaldırın.",
      "Renderer'ı yeniden yüklemek bir oturumun bekleyen onay ve soru kartlarını korur.",
    ],
  },

  {
    "version": "0.15.10",
    "date": "2026-09-28",
    "highlights": [
      "Eklenti pazarı artık eklentileri alfabetik sıra yerine rastgele sırada gösteriyor.",
    ],
  },

  {
    "version": "0.15.9",
    "date": "2026-09-27",
    "highlights": [
      "macOS DMG ve ZIP paketlerindeki eski ilk açılış yardım dosyalarını kaldırır.",
    ],
  },

  {
    "version": "0.15.6",
    "date": "2026-09-23",
    "highlights": [
      "Kayıtlı bağlantı ayarlarını değiştirmeden mevcut DeepSeek, xAI ve OpenAI hizmetlerinde yerel aramayı etkinleştirin.",
      "OpenAI ve ChatGPT/Codex model kataloglarında GPT-6 Astra, Sol ve Luna desteği eklenir.",
    ],
  },

  {
    "version": "0.15.5",
    "date": "2026-09-23",
    "highlights": [
      "OpenAI ve ChatGPT/Codex model kataloglarında GPT-6 Astra, Sol ve Luna desteği eklenir.",
    ],
  },

  {
    "version": "0.15.2",
    "date": "2026-09-21",
    "highlights": [
      "Sohbette görsel oluşturun ve düzenleyin; tek bir görsel modeli ve yerleşik imagegen becerisiyle toplu üretim yapın.",
      "Araç etkinlikleri konuşma genişliğini izler ve uzun etkinlik etiketleri düzgünce sığdırılır.",
      "Oturum değiştirdikten sonra yapıştırma tamamlansa bile yapıştırılan dosya ekleri korunur.",
      "Sağlayıcıları düzenlerken seçili varsayılan model korunur; model kaldırılırsa güvenli bir yedek kullanılır.",
      "İç içe düşünme ve araç etkinliği bölümlerini okumak, gezinmek ve kurtarmak kolaylaşır.",
      "Composer düzenleri, akıl yürütme kontrolleri ve çalışma alanı tema tutarlılığı iyileştirilir.",
      "Ayarlara, ağ ve geçici sağlayıcı hatalarını başarılı olana kadar yeniden deneyen isteğe bağlı bir anahtar ekler.",
    ],
  },

  {
    "version": "0.15.1",
    "date": "2026-09-19",
    "highlights": [
      "Ayarlar'dan SSH ile uzak ana bilgisayarları eşleyin ve yönetin; parola girişi, kurulum ve açılışta yeniden bağlanma dahildir.",
      "Yapay zeka ayar kartından istem geliştirmeyi (şablon, model ve akıl yürütme) yapılandırın.",
      "Seçili modelleri sürükleyerek yeniden sıralayın; sağlayıcıya düşünme düzeyi göndermeyen bir atlama düzeyi ekleyin.",
      "Kenar çubuğunu boyutlandırın veya daraltın; çift tıklayınca kenar çubuğu veya panel varsayılan genişliğine döner.",
      "Projeleri gruplu bir arşiv ve denetçiyle yönetin; her türü kendi çalışma tezgahından içe aktarın.",
      "Diğer ajan araçlarındaki skill ve MCP sunucularını tarayıp toplu içe aktarın.",
      "macOS menü çubuğu eklentisi yerel bir durum öğesinde kalır; tepside sınırlı oturum kısayolları vardır.",
      "Resmi macOS derlemeleri imzalanır, noter onaylanır ve uygulama içi güncellemeyi destekler.",
      "İmzalı macOS DMG iki simgeyle kurulur; imzasız açılış notu yalnızca ZIP'te kalır.",
      "Review yalnızca siz isteyince açılır; oturum açınca en son tura iner.",
      "Takılı bir gönderim kuyruğunu kurtarır ve sahte steering kökenlerini yok sayar.",
    ],
  },

  {
    "version": "0.15.0",
    "date": "2026-09-17",
    "highlights": [
      "Kuyruktaki istemleri yeniden sıralayın, düzenleyin, kilitleyin ve bir sonrakinin hemen çalışması için öne alın.",
      "Proje oluşturma iletişim kutusundan bir git deposunu klonlayın.",
      "Sohbet sütunu içinde konuşma içerik genişliğini sürükleyin.",
      "Skill pazarı kurulum hataları ölü bir düğme yerine yeniden deneme gösterir.",
      "Eklentinin bildirdiği sağlayıcılar yerel satır olarak görünür; API anahtarları ve güvenilir özel ajanlar dahildir.",
      "Eklentiler gerçek zamanlı bağlantı, genel kısayol, yetenek izinleri ve yedekli resmi kanal kullanabilir.",
      "Eklentiler tema değişkenleri, tema varlıkları ve saydam yüzen bir widget kaydedebilir.",
      "Bir projeyi sahip olduğu oturumlarla birlikte, ikinci bir onaydan sonra siler.",
      "Alt ajanlara sıralı bir model geri dönüş listesi verir; bitmiş bir alt ajan aynı Task kartından sürdürülür; gelen yerleşikler Ayarlar'dan açılıp kapatılır.",
      "Araç satırlarındaki dosya başvuruları doğru görünümü açar; ayrıntıları açmak okuma konumunu korur; Plan vurgusu opaktır.",
    ],
  },

  {
    "version": "0.14.9",
    "date": "2026-09-17",
    "highlights": [
      "Kuyruktaki istemleri yeniden sıralayın, düzenleyin, kilitleyin ve bir sonrakinin hemen çalışması için öne alın.",
      "Proje oluşturma iletişim kutusundan bir git deposunu klonlayın.",
      "Sohbet sütunu içinde konuşma içerik genişliğini sürükleyin.",
      "Skill pazarı kurulum hataları ölü bir düğme yerine yeniden deneme gösterir.",
      "Eklentinin bildirdiği sağlayıcılar yerel satır olarak görünür; API anahtarları ve güvenilir özel ajanlar dahildir.",
      "Eklentiler gerçek zamanlı bağlantı, genel kısayol, yetenek izinleri ve yedekli resmi kanal kullanabilir.",
      "Eklentiler tema değişkenleri, tema varlıkları ve saydam yüzen bir widget kaydedebilir.",
      "Bir projeyi sahip olduğu oturumlarla birlikte, ikinci bir onaydan sonra siler.",
      "Alt ajanlara sıralı bir model geri dönüş listesi verir; gelen yerleşik ajanlar Ayarlar'dan açılıp kapatılır.",
      "Araç satırlarındaki dosya başvuruları doğru görünümü açar; ayrıntıları açmak okuma konumunu korur; Plan vurgusu opaktır.",
    ],
  },


  {
    "version": "0.14.8",
    "date": "2026-09-14",
    "highlights": [
      "MCP pazarında resmi kayıttan ve kullanıcı tanımlı kaynaklardan MCP sunucularını tarayıp yükleyin.",
      "Skill pazarında seçilmiş ve GitHub kaynaklarından skill tarayıp yükleyin; kurulum herkese açık HTTPS ve boyut sınırlarıyla yapılır.",
      "Dosya görünümünü birlikte gelen File Manager eklentisi olarak sunar; paketlenmiş bir eklenti pazar güncellemesini koruyabilir.",
      "Çalışma paneli önizleme modu ekler, sohbet sütununun tabanını 450px'e yükseltir ve üç sütunlu düzende MainChat'i öne alır.",
      "Bağımsız oturumları keşfeder, host'a ait işbirliği iletileri gönderir ve işbirliği bağlantılarını açar.",
      "Alt ajanlar ebeveyn araçlarını devralabilir, Ayarlar'da birlikte gelen yerleşikler listelenir, bir UI tasarımcı yerleşiği eklenir ve oluşturma durumu ayrı gösterilir.",
      "Alt+Enter ile süren turu yönlendirin ve yapıştırılan metin dosyalarını düzenlemek için bestecide genişletin.",
      "Proje oluşturmayı yeniden tasarlar: çok klasörlü çalışma alanları, projeye ait bellek ve görsel bellek düzenleyici.",
      "İçe aktarılan pi paketlerinin bildirdiği bağımlılıkları ve skill'leri host güvenlik sınırının ardında yükler.",
      "Model bağlam penceresi ve en yüksek çıktı için hazır yongalar ekler, araç yongalarında Read satır aralıklarını gösterir ve başarısız sıkıştırmadan sonra bağlamı kurtarılabilir tutar.",
    ],
  },
  {
    "version": "0.14.6",
    "date": "2026-09-10",
    "highlights": [
      "Bu sürüm yerel verilerinizden eskiyse veya Apple Silicon üzerinde Intel sürümü çalışıyorsa sessizce başarısız olmak yerine uyarır.",
      "Yerel bir MCP masaüstü denetim düzlemi ekler; incelenmiş eklentiler masaüstünü yalnızca yerel onaydan sonra yönetir.",
      "Alt ajan ön ayar şablonları, sağlayıcıya bağlı model seçici ve yetkilendirme kartlarında etkin düşünme düzeyi ekler.",
      "Yapılandırılmış modellere takma ad verin, model kimliklerini kopyalayın ve modelin kendi API biçimini sağlayıcı geneli stile tercih edin.",
      "Edit aracındaki metin eşlemeyi satıra bağlı işlemlerle değiştirir ve hataya özel kurtarma rehberliği sunar.",
      "Sağlayıcıları görünür geri sayımla on kereye kadar yeniden dener ve yalnızca ilerleme içeren otonom turları kurtarır.",
      "macOS yükleyicisini yeniden tasarlar, Windows taşınabilir exe ve Linux RPM paketi ekler, GNOME tepsi ve dock simgelerini geri getirir.",
      "Kenar çubuğundan konuşma kimliklerini kopyalayın ve oturum klasörlerini açın; yalnızca simgeli eylemlerde yerelleştirilmiş ipuçları.",
      "Etkinlik satırında canlı süreç durumu ve sessiz aralıkları gösterir, görünüm alanına sabit bir çalışma paneli anahtarı ekler.",
      "Çalışma alanı yok sayma kurallarını uygular, kopuk sembolik bağlantıları çözer ve her yönlendirmede eklenti ağ çıkışını yeniden denetler.",
      "Proxy atlama kurallarına uyar, yapıştırılan özel kullanım glifleri korur ve dosya önizlemelerini düzenleyiciyi engellemeden yükler.",
    ],
  },
  {
    "version": "0.14.5",
    "date": "2026-09-09",
    "highlights": [
      "Her macOS DMG ve ZIP indirmesini yerel arm64 veya x64 mimarisiyle açıkça etiketleyin."
    ]
  },
  {
    "version": "0.14.4",
    "date": "2026-09-09",
    "highlights": [
      "Eklentiler için sınırlı büyük dosya aralığı okumaları ve gerçek sürükle-bırak hareketlerine bağlı dosya izinleri ekleyin.",
      "macOS imzalama ve noter onayını açıkça seçilebilir hale getirin ve güvenilir imzasız derlemeleri açma yönergeleri ekleyin."
    ]
  },
  {
    "version": "0.14.3",
    "date": "2026-09-09",
    "highlights": [
      "Intel macOS indirmelerini açıkça etiketleyerek yükleyici mimarisini anlaşılır hale getirin."
    ]
  },
  {
    "version": "0.14.2",
    "date": "2026-09-08",
    "highlights": [
      "Seçili modeli izleyen ve sıkıştırma yönergelerini gösteren bir bağlam kullanımı denetçisi ekleyin.",
      "Aranabilir seçim, toplu işlemler ve daha anlaşılır getirme hatalarıyla sağlayıcı ve model ayarlarını geliştirin.",
      "Oturum başlıklarını otomatik olarak özetleyin ve yeniden başlatmalar arasında korunan proje adlarına izin verin.",
      "Canlı durum, kompakt görev baloncukları, model kimliği ve en yeni çıktıya gitme özelliğiyle alt aracı panelini geliştirin.",
      "Etkileşimli sorular ve onaylar için yerel bildirimler gönderin; normal tamamlanmaları gelen kutusunun dışında tutun.",
      "Korece arayüz yerelleştirmesi ekleyin ve yerelleştirilmiş ayarları, pano geçmişini ve güvenli bağlantı işlemeyi geliştirin.",
    ]
  },
  {
    "version": "0.14.1",
    "date": "2026-09-08",
    "highlights": [
      "Delegasyon modeli yapılandırılmadığında alt aracıların üst modelden miras almasını sağlayın.",
      "Üst model kimliklerinin kullanılamayan delegasyon modelleri olarak yanlışlıkla reddedilmesini önleyin.",
    ]
  },
  {
    "version": "0.14.0",
    "date": "2026-09-08",
    "highlights": [
      "Doğrulama ve desteklenmeyen SOCKS4 kimlik bilgilerinin açıkça ele alınmasıyla, sağlayıcı başına giden HTTP proxy’lerini yapılandırın.",
      "CC Switch ve yerel aracı depolarından sağlayıcı profillerini ve model yapılandırmalarını içe aktarın.",
      "Özel sağlayıcı üst bilgileri ve User-Agent ayarları ekleyin; ayrıca MiniMax ön ayarı ve daha anlaşılır model getirme hataları kullanın.",
      "Birleşik seçiciden dosya ekleyin; oturum taslağı kopyalarını ve satır içi görüntü desteğini kullanın.",
      "Geleneksel Çince, Almanca, İspanyolca ve Fransızca arayüzlerin yanı sıra aranabilir görünüm ve sağlayıcı ayarları ekleyin.",
      "Okuma yazı boyutlarını, tipografiyi ve simgeleri tutarlı biçimde ayarlayın; yetkilendirme kartlarında seçili alt aracının modelini gösterin.",
    ]
  },
  {
    "version": "0.13.11",
    "date": "2026-09-07",
    "highlights": [
      "Eklentilerin modelleri listelemesine, oturum içi oturum bağlamını okumasına ve kimlik bilgileri almadan ana bilgisayarın sahip olduğu tamamlamaları talep etmesine izin verin."
    ]
  },
  {
    "version": "0.13.10",
    "date": "2026-09-07",
    "highlights": [
      "Yanlışlıkla veri kaybını önlemek için çıkmadan önce (Cmd+Q, tepsi veya menü) onaylayın."
    ]
  },
  {
    "version": "0.13.9",
    "date": "2026-09-06",
    "highlights": [
      "Sürüm altyapısı için sürüm artışı."
    ]
  },
  {
    "version": "0.13.8",
    "date": "2026-09-06",
    "highlights": [
      "Resimler de dahil olmak üzere proje dosyalarını arayın ve önizleyin, ardından bunları özel bir görüntüleyici sayfasından varsayılan uygulamayla açın.",
      "Çalışma paneli Tarayıcısını, diğer eklenti görünümleriyle aynı izolasyona sahip, paketlenmiş bir eklenti olarak çalıştırın.",
      "Enter'dan sonra @ dosya çiplerini tutun ve planlama sırasında mod çipine darbe verin.",
      "Sohbet, eklentiler ve önizlemelerden yalnızca http(ler) ve mailto bağlantılarını açın."
    ]
  },
  {
    "version": "0.13.7",
    "date": "2026-09-06",
    "highlights": [
      "Yalnızca kullanıcı mesajlarını göstermek yerine, yeniden başlatma sonrasında tamamlanmış AI yanıtlarını koruyun.",
      "Siz onları durdurana veya üst öğe onları durdurana kadar arka plan alt aracılarını çalışır durumda tutun.",
      "Aracının altı saate kadar bir Bash zaman aşımı seçmesine izin verin, böylece uzun işler 60 saniyede sonlandırılmaz."
    ]
  },
  {
    "version": "0.13.6",
    "date": "2026-09-06",
    "highlights": [
      "Yapıştırılan dosya kullanıcı iletilerinin boyutunu, ileti dizisi boyunca uzatmak yerine içeriğine uygun şekilde tutun."
    ]
  },
  {
    "version": "0.13.5",
    "date": "2026-09-06",
    "highlights": [
      "A2A aracısını ve eşler arası konuşma araçlarını kaldırın.",
      "A2A'nın kaldırılmasından sonra bozulan aracı çalışma zamanı testlerini düzeltin."
    ]
  },
  {
    "version": "0.13.4",
    "date": "2026-09-05",
    "highlights": [
      "Ayarlar → Genel'e Türkçe ve aranabilir bir dil seçici ekleyin.",
      "Temayı, eklenti temaları da dahil olmak üzere dil gibi aranabilir bir seçici haline getirin.",
      "Ekleme sağlayıcısı Hizmet listesini düzleştirin, Xiaomi, Zhipu ve Z.AI'yi ekleyin ve Hizmeti aranabilir hale getirin.",
      "Ayarlar → Sürüm ve işletim sistemi bilgilerinin önceden doldurulmuş olduğundan sorunu bildirin.",
      "Canlı transkript birleştiğinde akıştaki konuşmanın kronolojik sıraya göre değişmesini sağlayın."
    ]
  },
  {
    "version": "0.13.3",
    "date": "2026-09-05",
    "highlights": [
      "Önceki transkripti ekranda tutmadan Yeni Görevi hemen boş bir hedefe açın.",
      "Doldurulmuş bir Okuma penceresini tamamlanmış olarak değerlendirin ve kesilmiş çipi gerçek kesmeler için saklayın.",
      "Eski bir arşivi geri yüklemek yerine, yeniden oluşturulan varyantlar arasında geçiş yaparken daha sonraki konuşmaları koruyun."
    ]
  },
  {
    "version": "0.13.2",
    "date": "2026-09-05",
    "highlights": [
      "Giriş yeniden bağlandığında veya pencere gizlendiğinde, dosya çipleri de dahil olmak üzere gönderilmemiş besteci taslaklarını saklayın.",
      "Her zaman en güçlü olanı kullanmak yerine, yeni oturumları model bağlamanın varsayılan düşünme düzeyinde başlatın.",
      "Yukarı kaydırdıktan sonra en yeniye atlama kontrolüyle, genişletilmiş alt aracı çalıştırmalarını en son çıktıya kaydırılmış halde tutun.",
      "Bir dönüş yapılırken bir seviyeyi sabitlerken düşünme seviyesi menüsünü kullanılabilir durumda tutun.",
      "Ekleme sağlayıcı alanlarının tamamen görünür olmasını ve dar bir pencerede odaklanmasını sağlayın.",
      "Pencerenin artık opak bir panel olarak yanıp sönmemesi için macOS başlangıç ​​ekranını kenar çubuğu camıyla eşleştirin."
    ]
  },
  {
    "version": "0.13.1",
    "date": "2026-09-05",
    "highlights": [
      "Atomik eklenti çiplerini besteci giriş satırına üç satırlık varsayılan yükseklikle ekleyin.",
      "Kontrol noktası akışı yanıtları verir, böylece transkripti yeniden yazmadan bırakılma, sepet kaybı ve Durma durumlarında hayatta kalırlar.",
      "Başarılı tamamlamaları bildirim gelen kutusunda gizleyin.",
      "Akış içi kenarlıkları ve bölücüleri kaldırın ve kaydırma çubuklarını yalnızca fareyle üzerine gelindiğinde veya kaydırma sırasında gösterin.",
      "Boş ana ekranda açık ve koyu GIF maskotlarını oynatın."
    ]
  },
  {
    "version": "0.13.0",
    "date": "2026-09-04",
    "highlights": [
      "Kenar çubuğu oturum satırlarına, çalışma alanını, şubeyi ve güncelleme zamanını gösteren zengin bir vurgulu kart ekleyin.",
      "Daha derin cam derinliği için macOS kenar çubuğunu pencere altı canlılık malzemesine değiştirin.",
      "Kenarlıksız bir cam kenar için macOS kenar çubuğu yerleştirme dikişini çıkarın.",
      "Boş ana ekranda temaya özel sekiz kareli el sallayan maskotları oynatın.",
      "İlk oluşturmada ileri referanslı bir değişkenin neden olduğu kenar çubuğu çökmesini düzeltin."
    ]
  },
  {
    "version": "0.12.4",
    "date": "2026-09-04",
    "highlights": [
      "MainChat'in sol kenar çubuğu gibi yeniden akması için sağ çalışma panelini uygulama penceresinin içinde tutun.",
      "Pencere sınırlarını koruyarak çalışma panelini işaretçi veya klavye kontrolleriyle iç bölmesinden yeniden boyutlandırın.",
      "Daha sorunsuz gezinme için oturum değiştirme sırasında sayfalanmış transkript okumalarını tekilleştirin.",
      "Kenar çubuğunun düzen davranışını değiştirmeden yerel bir macOS kenar çubuğu yüzey işlemi ekleyin."
    ]
  },
  {
    "version": "0.12.3",
    "date": "2026-09-03",
    "highlights": [
      "Seçilen modelin yayınlanan içerik penceresine göre içerik kullanımını göster.",
      "Modele özgü bağlam sınırlarının sağlayıcı ayarları, Oluşturucu ve çalışma zamanı genelinde tutarlı olmasını sağlayın.",
      "Modelleri değiştirirken ve etkin dönüşler sırasında Composer bağlamsal rehberliğini sabit tutun."
    ]
  },
  {
    "version": "0.12.2",
    "date": "2026-09-03",
    "highlights": [
      "Ana bilgisayarın gidiş dönüş yolculuğu tamamlanmadan önce görünen kullanıcı mesajı satırını düzeltin.",
      "Eski içeriği önlemek için göndermeden önce taslak istemini temizleyin.",
      "Daha düzgün bir görüntü oluşturma için uzun transkriptleri bir iskelet örtü altına yerleştirin."
    ]
  },
  {
    "version": "0.12.1",
    "date": "2026-09-03",
    "highlights": [
      "Sağlayıcı ayarlarını kaydettikten ve uygulamayı yeniden başlattıktan sonra alt aracı yetkisi için modelleri etkin durumda tutun.",
      "Oturumları yeniden açarken canlı yanıtları görünür tutun."
    ]
  },
  {
    "version": "0.12.0",
    "date": "2026-09-02",
    "highlights": [
      "Eşzamanlı alt aracıları Agent2Agent (A2A) protokolü üzerinden koordine edin: Çalışan eşleri Ajan Kartları olarak keşfedin, dayanıklı görevleri ve yazılan mesajları paylaşın ve görev güncellemelerini yayınlayın; bu, önceki işlem içi eş mesajlaşmanın yerini alır."
    ]
  },
  {
    "version": "0.11.4",
    "date": "2026-09-01",
    "highlights": [
      "Apple Silicon yapılarının yanı sıra yerel macOS Intel DMG ve ZIP yükleyicilerini yayınlayın.",
      "macOS güncelleyici akışlarını her iki yerel mimaride birleşik tutun."
    ]
  },
  {
    "version": "0.11.3",
    "date": "2026-08-31",
    "highlights": [
      "Her alt aracıya bir temsilci kataloğundan kendi modelini atayın veya ana görüşmenin seçimini devralmasına izin verin.",
      "Eşzamanlı alt aracıların, konu filtreli, iş parçacığı şeklinde eş mesajlaşma yoluyla birbirlerine mesaj göndermesine izin verin.",
      "Birden fazla alt temsilcinin bir konuyu turlar boyunca tartıştığı ve sonucu özetlediği yapılandırılmış yuvarlak masa tartışmaları yürütün.",
      "Model yapılandırma kontrollerini (delegasyon onay kutusu, özel model bölümü ve yazı tipi boyutları) paneller arasında uyumlu hale getirin.",
      "Yetkilendirme ipucu metnini daha temiz bir simge araç ipucuyla değiştirin."
    ]
  },
  {
    "version": "0.11.2",
    "date": "2026-08-31",
    "highlights": [
      "Sohbet alanı yanıp sönmeden son konuşmalar arasında geçiş yapın: her biri kendi bölmesini korur ve kaydırma konumu da dahil olmak üzere tam olarak bıraktığınız gibi yeniden görünür.",
      "Yukarı kaydırdığınız bir görüşmeye dönün ve o noktaya geri dönün; ilk kez açılan bir oturum hâlâ en yeni sırasında başlar.",
      "Yeni bir ileti dizisi yüklenirken, transkripsiyonun soluklaşmasını izlemek yerine mevcut ileti dizisini okumaya devam edin.",
      "Metni değiştirmeden bıraksanız bile, düzenlenmiş bir istemi yeniden deneyin.",
      "Aracının daha eski bir isteği alması yerine, otomatik bağlam sıkıştırmasının ardından elinizdeki görev üzerinde çalışmaya devam edin."
    ]
  },
  {
    "version": "0.11.0",
    "date": "2026-08-30",
    "highlights": [
      "Paket kataloğa geri dönmeden önce AI hizmetinden kendi modellerini isteyen, keşif odaklı tek bir formda bir sağlayıcı ayarlayın.",
      "Models.dev kataloğundan alınan, yetenek rozetlerini ve bağlam boyutunu gösteren, aranabilir bir listeden bir model seçin.",
      "Ek yeteneklerini ve model bağlama başına varsayılan düşünme düzeyini geçersiz kılın ve yalnızca bir modelin yayınladığı düşünme düzeylerini görün.",
      "Yalnız bir alt aracı delegasyonunu yaşam döngüsü satırlarına sahip kendi kartı olarak okuyun ve transkripti genişletmek yerine genişletilmiş bir temsilci çalıştırmasını kaydırın.",
      "Geçmiş yüklenirken konuşma özetini erişilebilir tutun ve oturumlar yüklenirken boş bir liste yerine bir çerçeve görün.",
      "Büyük bir metin bloğunu besteciye yapıştırın ve yazmayı yeniden akış yolunun dışında tutarak bir oturum dosyasına dökmesini sağlayın.",
      "Ekranlar arasında sürüklerken pencereyi bıraktığınız yerde tutun ve başlık çubuğu bandını macOS hedef sayfalarına ayrılmış halde tutun.",
      "Reddedilen dosya ve arama aracı çağrılarına ve milisaniye cinsinden verilen komut zaman aşımına karşı daha az dönüş kaybedersiniz."
    ]
  },
  {
    "version": "0.10.9",
    "date": "2026-08-28",
    "highlights": [
      "Becerileri, alt aracıları ve MCP sunucularını, düzey filtreleri, arama ve onaylanmış kaldırma özellikleriyle Ayarlar'daki tek bir yetenek çalışma tezgahından yönetin.",
      "Doğru boyutlandırılmış araç çubuğu ve boş durum kontrolleriyle, yetenek çalışma tezgahını ve ayarların üst bandını her iki temada da okunabilir tutun.",
      "Kaydırırken, oturumları değiştirirken ve mini harita üzerinde gezinirken, transkriptin yerine oturmasına gerek kalmadan uzun konuşmaların hızlı yanıt vermesini sağlayın.",
      "Geçmiş bir oturumu boş olarak göstermek yerine, eski yapılar tarafından yazılan her transkript satırını yükleyin.",
      "Bir düzenlemeyi yeniden oluştururken veya yeniden gönderirken seçtiğiniz mesajdaki transkripti kesin ve kenar çubuğunda her zaman çatallanmış bir oturumu listeleyin.",
      "Alt aracı canlılığını herhangi bir yanıta göre değerlendirin, her yerleşik alt aracının dönüşlerini sınırlayın ve süresi dolmuş bir beklemeyi başarısız yerine hala çalışıyor olarak rapor edin.",
      "Tur başına bir paylaşılan bütçede 1/2/4/8 saniye beklemeyle geçici bir sağlayıcı arızasını dört defaya kadar yeniden deneyin ve gerçek girişimi akış ortasında rapor edin."
    ]
  },
  {
    "version": "0.10.8",
    "date": "2026-08-26",
    "highlights": [
      "Windows yerel pencere kontrollerini çerçevesiz kabuktaki panel eylemlerinden izole tutun.",
      "Geçici sohbetlere, dosyalarının proje çalışmalarından ayrı kalması için yalıtılmış çalışma alanları verin.",
      "Komut başlatıcıdaki bilgi istemi geliştirmesini daha net bir bot modeli simgesiyle geri yükleyin.",
      "Kenar çubuğu kaydırma çubuklarını hareketsiz durumdayken sessiz tutarken gösterin."
    ]
  },
  {
    "version": "0.10.7",
    "date": "2026-08-25",
    "highlights": [
      "Taslakların ve devam eden dönüşlerin hizalı kalması için Composer'ın gönderme ve durdurma kontrollerini tek bir sabit yuvada tutun.",
      "İstem geliştirmeyi bağımsız bir araç çubuğu simgesi olmadan komut başlatıcıdan kullanılabilir durumda tutun.",
      "Kenar çubuğu kaydırma çubuklarının gezinme sırasında keşfedilebilir kalmasını sağlarken, kullanımda değilken daha sessiz olmasını sağlayın."
    ]
  },
  {
    "version": "0.10.6",
    "date": "2026-08-25",
    "highlights": [
      "Yeni bir oturum oluşturulmadan önce de dahil olmak üzere, Composer'da seçilen tam model için Düşünme yeteneklerini gösterin.",
      "Yeni oturumları seçilen akıl yürütme modelinin yayınlanan en güçlü düzeyinde başlatın."
    ]
  },
  {
    "version": "0.10.5",
    "date": "2026-08-25",
    "highlights": [
      "Windows pencere kontrollerini çerçevesiz kabuktaki panel eylemlerinden izole tutun.",
      "Genişletilmiş uzunluk önekine sahip yollar dahil, Windows proje klasörlerini ve dosyalarını güvenilir bir şekilde açın.",
      "Orijinal satır sonu stilini değiştirmeden CRLF dosyalarını düzenleyin."
    ]
  },
  {
    "version": "0.10.4",
    "date": "2026-08-25",
    "highlights": [
      "Konuşma seçicide yalnızca yapılandırılmış sağlayıcı modellerini göster, bu arada kayıtlı modelleri keşif kullanılamadığında kullanılabilir durumda tut.",
      "Çerçevesiz pencere kontrol bandını opak tutun, böylece sayfa içeriği hiçbir zaman yerel kontroller aracılığıyla gösterilmemelidir.",
      "Çalışma paneli açıkken sohbet genişliğini sabit tutun ve yalnızca sohbet penceresi çöktükten sonra sınırlarını geri yükleyin."
    ]
  },
  {
    "version": "0.10.3",
    "date": "2026-08-25",
    "highlights": [
      "Tek seferlik bilgi istemi iyileştirmesini geliştirerek mevcut taslağın ve dosya referanslarının bozulmadan kalmasını sağlayın.",
      "Bestecinin gönderme ve durdurma eylemlerini görünür taslak ve çalışan oturumla uyumlu tutun.",
      "TaskWait dönüşleri ve oluşturucunun yeniden yüklemeleri sırasında arka plandaki yetki verme meta verilerini koruyun.",
      "Çatallanmış oturumların geçmişini ve transkriptini dallanmadan hemen sonra kullanıma hazır tutun."
    ]
  },
  {
    "version": "0.10.2",
    "date": "2026-08-24",
    "highlights": [
      "Kenar çubuğu daraltıldığında sohbet içeriğini ve oluşturucuyu rahatça ortalanmış halde tutun.",
      "Geçmişin yeniden oynatılması da dahil olmak üzere, dosyanın tamamını belleğe yüklemeden büyük resim ekleri hazırlayın."
    ]
  },
  {
    "version": "0.10.1",
    "date": "2026-08-24",
    "highlights": [
      "Bir çalıştırma etkinken gönderilen kuyruk istemleri ve mevcut taslağı kaybetmeden bunları sırayla teslim eder.",
      "Boşta kalma ve toplam süre zaman aşımlarına sahip arka plan alt aracıları bağlanır ve bir temsilcinin zaman aşımına uğradığını gösterir.",
      "Uzun oturum geçmişlerini sınırlı sayfalara yükleyin ve yukarı kaydırdıkça önceki mesajları alın."
    ]
  },
  {
    "version": "0.10.0",
    "date": "2026-08-21",
    "highlights": [
      "Sağlayıcı başına birden fazla model yapılandırın ve bunlar arasında doğrudan besteciden geçiş yapın.",
      "Aracı yeteneklerini, daha net kapsam blokları ve menülerle yeniden tasarlanan Ayarlar stüdyosunda yönetin.",
      "Yeni bir özellik olarak ana bilgisayar panosu geçmişini eklentilere gösterin.",
      "Boş oturumların kalıcı olmasını sağlayın, böylece yeniden başlatıldıktan sonra gösterilip yeniden kullanılabilirler.",
      "Daha net bir sağlayıcı hiyerarşisi ve istikrarlı kaydırmayla model seçicinin kullanımını kolaylaştırın.",
      "Büyük dosyaların güvenilir şekilde disk belleğine alınabilmesi için Okuma sonuçlarındaki toplam satır sayısını her zaman raporlayın.",
      "Hızı sınırlı akışları yeniden denemelerde daha güvenilir bir şekilde kurtarın.",
      "Seçilen dosyaları Dosyalar panelinden açarken dosya yöneticisinde gösterin."
    ]
  },
  {
    "version": "0.9.1",
    "date": "2026-08-20",
    "highlights": [
      "Kenar çubuğunda tanınmalarını kolaylaştırmak için sabitlenen proje simgelerini belirgin hale getirin.",
      "Alt aracı etkinliğinin, tamamlandıktan sonra Çalışıyor durumunda takılıp kalmasını önleyin.",
      "Eklenti sayfalarını ve panellerini uygulama kromunun geri kalanıyla daha yakın bir şekilde hizalayın.",
      "Bestecide yazmayı ve gönderme gecikmesini azaltın.",
      "Uzun transkriptlerin daha düzgün kaydırılmasını sağlayın ve oturumlar arasında geçiş yaparken flaşın önlenmesini sağlayın.",
      "Boş ana destek çizgisini ve alta hizalanmış besteci düzenini geri yükleyin."
    ]
  },
  {
    "version": "0.9.0",
    "date": "2026-08-20",
    "highlights": [
      "Paketlenmiş Dosyalar panelinde proje dosyalarına göz atın ve bunları işletim sisteminin varsayılan uygulamasıyla açın.",
      "Çalışma paneline eklentinin katkıda bulunduğu yalıtılmış görünümler ekleyin ve pazar yerinin kaynağını ve geri çekilmiş sürüm durumunu görünür tutun.",
      "Bash çıktısını konuşmada ve etkileşimli kabukları harici terminalde tutarken yerleşik etkileşimli terminali kaldırın.",
      "Sağlayıcının hız sınırlarını yinelenen asistan mesajları olmadan yeniden deneyin, ardından yeniden deneme bütçesi tükendiğinde Devam'ı teklif edin.",
      "Model, araç, önbellek ve sıkıştırma kullanımını bir bakışta görmek için kompakt bağlam özetini kullanın.",
      "Bestecideki yerelleştirilmiş eğik çizgi komutu ipuçları aracılığıyla beş temel oturum komutunu öğretin.",
      "Karşılama ve komut ipuçları sorunsuz bir şekilde dönerken, ev ve konuşma oluşturucularını aynı hizada tutun."
    ]
  },
  {
    "version": "0.8.1",
    "date": "2026-08-19",
    "highlights": [
      "Birden fazla satıcı hesabında oturum açın ve her sağlayıcı için kullanılan hesabı seçin.",
      "Resim eklerinin ne zaman destekleneceğine karar vermek için her modelin yeteneklerini kullanın.",
      "Ortaya çıkaran modeller için doğrudan bestecinin akıl yürütme çabasını seçin.",
      "Çakışan oturumları önlemek için veri dizini başına bir PI-Desktop örneğini tutun.",
      "Ayarları daha net gruplar halinde düzenleyin ve sağlayıcı hesap yönetimini basitleştirin.",
      "Yerleşik alt aracıları üst konuşmanın izin moduyla uyumlu tutun."
    ]
  },
  {
    "version": "0.8.0",
    "date": "2026-08-17",
    "highlights": [
      "Arka plan alt aracılarına yetki verin ve konuşmayı engellemeden sonuçlarını bekleyin.",
      "Çalışan alt aracı sınırını 10'a yükseltin ve her aracının izin kapsamını devredilen çalışmaya uygulayın.",
      "Ortak arka plan görevleri için yerleşik gezgin ve düzeltici alt aracıları ekleyin.",
      "Bir kez pencereyi kapatmanın tepsiye küçültülmesi mi yoksa çıkılması mı gerektiğini sorun, ardından seçimi hatırlayın.",
      "Eklenti panellerinin uygulama dilini ve renk modunu takip etmesine izin verin.",
      "Yanıtı durdurmak yerine aynı sırada akış ortası hız sınırı hatalarını yeniden deneyin.",
      "Bir sepet kesintisinden sonra onaylanmış Plan çalıştırmalarını kurtarın.",
      "Sepetli çarpışma bildirimlerinin zaten kapalı olan bir pencereyi kırmasını önleyin."
    ]
  },
  {
    "version": "0.7.0",
    "date": "2026-08-15",
    "highlights": [
      "Eklenti dosyası erişimini her eklentinin beyan edilen dosya kapsamıyla kısıtlayın ve silinen dosyaları kolay kurtarma için çöp kutusuna gönderin.",
      "Her eklentinin bildirilen dosya kapsamını izinlerinin yanında gösterin.",
      "Eklenti ağ isteklerini her eklentinin bildirilen alan adı izin verilenler listesiyle sınırlandırın.",
      "Daha derin entegrasyonların çalışmaya devam etmesi için bilinmeyen eklenti paneli kanallarını eklentiye iletin.",
      "Geçiş yapıldığında kenar çubuğunun daralmasının titremesini önleyin.",
      "Aracı düzenlemelerini satır bağlantılı hale getirin, böylece kesintiye uğrayan düzenleme, dönüşü sessizce bitirmek yerine sorunsuz bir şekilde kurtarılır.",
      "Daha tutarlı bir arayüz için kart tipografi hiyerarşisini uyumlu hale getirin.",
      "Masaüstü kabuğunu ve aracı çalışma zamanını en son Electron ve pi sürümlerine yükseltin."
    ]
  },
  {
    "version": "0.6.0",
    "date": "2026-08-14",
    "highlights": [
      "Belirteç ve önbellek istatistiklerini görmek için tıklandığında içerik kullanım denetçisini açın.",
      "Yeni bir klavye kısayoluyla çalışma paneli görünürlüğünü değiştirin.",
      "İlk mesaj gönderilene kadar yeni görev taslaklarını geçmişin dışında tutun.",
      "Kişiselleştirilmiş tipografi için paketlenmiş OFL yazı tiplerini içeren özel bir genel yazı tipi seçici ekleyin.",
      "Daha hızlı erişim için başlatıcıda yakın zamanda kullanılan eklentileri hatırlayın.",
      "Geliştirici modu için içerik menüsüne oturum yolunu kopyala ekleyin.",
      "Yazı tipi seçici kırpmasını ve Sistem varsayılan sıfırlama sorunlarını düzeltin.",
      "Pencere kapatıldıktan sonra macOS PI-Desktop'u Dock'ta ve Cmd+Sekme'de tutun.",
      "Besteci gönderildikten sonra çöktüğünde sohbet metnini sabit tutun.",
      "Çalışma paneline daha net bir yönlendirmeyle gerçek bir boş durum verin."
    ]
  },
  {
    "version": "0.5.11",
    "date": "2026-08-13",
    "highlights": [
      "Eklenti pazarı için çevrimdışı kullanılabilirlik ve meta veri yenileme ekleyin.",
      "Daha hızlı oturum kurtarma için konuşma başına oluşturucu taslaklarını önbelleğe alın.",
      "Eklenti paneli başlıklarını yerelleştirin ve panel penceresi kromunu uyarlayın.",
      "Koyu yüzeylerdeki maskot anahtar rengini düzeltin.",
      "Daha hızlı etkileşimler için macOS başlatıcısı kısayol gecikmesini azaltın."
    ]
  },
  {
    "version": "0.5.10",
    "date": "2026-08-13",
    "highlights": [
      "Eklenti içeriğinin yerel kontrollerden uzak kalması için eklenti paneli penceresi kromunu ve güvenli alanları hassaslaştırın.",
      "Eklentiler sayfası hiyerarşisini iyileştirin ve daha net bir uzantı iş akışı için genel bakış kopyasını azaltın.",
      "Daha net bir menü çubuğu görünümü için doğru macOS tepsi şablonu simgesini kullanın."
    ]
  },
  {
    "version": "0.5.9",
    "date": "2026-08-13",
    "highlights": [
      "Daha tutarlı bir iş akışı için Hedef modunun otomatik izin işlemeyi kullanmasını sağlayın.",
      "Başka bir uygulamaya odaklanıldığında da dahil olmak üzere daha hızlı açılması için genel eklenti başlatıcıyı önceden ısıtın.",
      "Güvenilir simge durumuna küçültme, büyütme ve kapatma kontrolleriyle eklenti panellerine yerel pencere kromu verin.",
      "İki dilli dokümantasyon sitesini eksiksiz İngilizce ve Basitleştirilmiş Çince kılavuzlar ve spesifikasyonlarla yenileyin."
    ]
  },
  {
    "version": "0.5.8",
    "date": "2026-08-12",
    "highlights": [
      "Başka bir uygulamaya odaklanıldığında Windows Alt+Space genel eklenti başlatıcısını geri yükleyin.",
      "MacOS, Windows ve Linux'ta simge durumuna küçültüldüğünde PI-Desktop'un sistem tepsisinde kullanılabilir olmasını sağlayın.",
      "Açık ve koyu temalarda yerel seçim menüsünün okunabilirliğini iyileştirin."
    ]
  },
  {
    "version": "0.5.7",
    "date": "2026-08-12",
    "highlights": [
      "Tek seçimli, çoklu seçimli, özel yanıtlar, atlama ve reddetme akışlarıyla asktool soruları ekleyin.",
      "Yanıtlanmış, yanıtlanmamış ve atlanmış göstergelerle çoklu soru ilerlemesini görünür tutun.",
      "Etkileşimli soruları Plan ve Hedef onaylarıyla aynı oluşturucu onay yüzeyine yerleştirin.",
      "Onay kartlarını basitleştirin ve bir sonraki istek için seçilen onay modunu hatırlayın."
    ]
  },
  {
    "version": "0.5.6",
    "date": "2026-08-11",
    "highlights": [
      "Kurulu eklentileri mevcut çalışma alanından ayrılmadan genel klavye başlatıcısından açın.",
      "Uzun konuşmaların okunabilir kalmasını sağlamak için genişletilmiş düşünme, araç ve alt aracı ayrıntılarını daraltın.",
      "Görev yapılandırmasını etkin dönüşler sırasında kullanılabilir durumda tutun ve durduktan sonra üretim istatistiklerini gösterin.",
      "Daha net görsel gruplama için arayüz genelinde köşe hiyerarşisini hassaslaştırın."
    ]
  },
  {
    "version": "0.5.5",
    "date": "2026-08-11",
    "highlights": [
      "Paralel alt aracıları ve bunların görev ilişkilerini doğrudan konuşmada görselleştirin.",
      "Yapıştırılan dosya referanslarını kompakt tutun ve bir dönüşü durdurduktan sonra çiplerini geri yükleyin.",
      "Oturum oluşturma sırasında mod kontrollerini kullanılabilir durumda tutun ve transkript gönderildikten sonra sabitlendi.",
      "Yerel araçlar yanlış bir dosya yolu aldığında daha sorunsuz bir şekilde kurtarma yapın.",
      "Kenar çubuğu altbilgisi eylemleri ve kullanıcı mesajlarındaki sarılmış bağlantılar iyileştirildi."
    ]
  },
  {
    "version": "0.5.4",
    "date": "2026-08-08",
    "highlights": [
      "Boş ev maskotunu daha yavaş boşta poz değişiklikleri ve fareyle üzerine gelindiğinde sürekli oynatmayla iyileştirin."
    ]
  },
  {
    "version": "0.5.0",
    "date": "2026-08-07",
    "highlights": [
      "Kullanıcı tanımlı aracılar, sabitlenmiş modeller, ilişkilendirme ve oturum kalıcılığı ile bir Görev aracının arkasında sınırlı alt aracıları çalıştırın.",
      "Kayıt defteri yeniden yüklemeleri ve daha net salt okunur durumuyla Uzantılardaki alt aracıları yönetin.",
      "Boşta kalma süresi sırasında, transkript geçmişini koruyarak ve sıkıştırma satırları ile uyarıları göstererek bağlam denetim noktaları hazırlayın ve yükleyin.",
      "İkinci sözleşme modu olarak Hedef modunu ekleyin ve mod komutları aracılığıyla yapıştırılan dosya referanslarını koruyun.",
      "Ana bilgisayar yeniden bağlandığında, daha sessiz rutin sökme tanılamalarıyla alt aracıyı ve ana bilgisayar destekli panelleri geri yükleyin.",
      "Çalışma panelini ve uzantı yüzeylerini daha net meta veriler, kontroller ve koyu tema kontrastıyla güzelleştirin."
    ]
  },
  {
    "version": "0.4.3",
    "date": "2026-08-05",
    "highlights": [
      "Yalnızca Aracılara Özel Plan iş akışını dayanıklı Markdown kontrol noktaları, onay ve sıraya alınmış yürütme ile tamamlayın.",
      "Tek bir Uzantı kapsam kontrolüyle proje kapsamlı MCP sunucuları ve Beceriler ekleyin.",
      "Çalışma alanlarında harici yol izinlerini ve yerel arama kapsamını güçlendirin.",
      "Çözüm ve mod komutları etkin oturumu değiştirdikten sonra Plan onay yüzeylerinin kapatılmasını sağlayın.",
      "Uzun konuşmalar otomatik olarak sıkıştırılır: transkript her mesajı saklar, her sıkıştırmanın nerede gerçekleştiğini işaretler ve yeni bir oturum başlatıp başlatmayacağınıza karar verebilmeniz için sizi uyarır."
    ]
  },
  {
    "version": "0.4.2",
    "date": "2026-08-03",
    "highlights": [
      "Daha iyi şeffaflık için sohbet metni başlığında bağlam önbelleği isabet oranını göster."
    ]
  },
  {
    "version": "0.4.1",
    "date": "2026-08-02",
    "highlights": [
      "GitHub Sürümlerini güncelleyin ve standart PI-Desktop deposuna olan bağlantıları otomatik olarak güncelleyin.",
      "PI-Desktop veri havuzu adını kullanmak için projeyi, eklentiyi ve sürüm belgelerini yenileyin."
    ]
  },
  {
    "version": "0.4.0",
    "date": "2026-08-01",
    "highlights": [
      "Eklentiler artık becerilere, temalara, MCP sunucularına, yerleşik hizmetlere ve eklentiler arası mesaj veriyoluna katkıda bulunabilir.",
      "Eklenti SDK'sı tüm yeni yetenek türlerini bildirir, böylece yazarlar bunları bildirimden etkinleştirebilir.",
      "Ana bilgisayar çekirdeği, yetenek katkılarını doğrular ve eklenti başına izinleri otomatik olarak türetir.",
      "Aracı sistemi istemi artık araca duyarlı konuşmalar için eklenti tarafından bildirilen becerileri içeriyor.",
      "Eklentiler sayfası, şablon seçici, kaydetme sırasında çalışırken yeniden yükleme ve yazma araçlarıyla yeniden tasarlandı.",
      "Bir şablondan eklenti oluşturmak artık iskele klasörünü proje olarak açıyor.",
      "Daha temiz kontroller ve bağlam eylemleri içeren birleşik çalışma paneli başlık menüsü.",
      "Stiller yüzey başına kısmi parçalara bölünmüştür; yinelenen ve ölü CSS kaldırıldı."
    ]
  },
  {
    "version": "0.3.0",
    "date": "2026-07-31",
    "highlights": [
      "Ayarlar proje arşivi artık bölüm başına sayımlar, canlı arama ve sıralama kontrolleri ile gruplandırılmış bölümleri (Sabitlenmiş / Tümü / Arşivlenmiş) gösteriyor.",
      "Çalışma paneli yerleştirme alanı genişliği, daha iyi yerleşim oranları için daha dardır.",
      "Açık temadaki geçiş stilini düzeltin."
    ]
  },
  {
    "version": "0.2.11",
    "date": "2026-07-31",
    "highlights": [
      "Genel Arama artık sohbetleri, sayfaları, Ayarları ve yerleşik veya eklenti komutlarını tek bir yerde buluyor.",
      "Görünüm kontrolleri artık tema ve dil önizleme kartlarını kullanıyor; otomatik dil, işletim sistemi yerel ayarını doğru şekilde takip ediyor.",
      "Ayarlar artık daha net gezinme için özel Yapay Zeka ve Kısayollar bölümlerine sahip.",
      "Aracı artık katmanlı AGENTS.md/CLAUDE.md proje talimatlarını global ve proje AGENTS.md düzenleyicileriyle birlikte yüklüyor.",
      "Proje arşivi artık oturum başlıklarını arıyor ve en yeni etkinlikleri, oturum sayılarını, zaman damgalarını ve genişletilebilir geçmişi gösteriyor.",
      "Korumalı alana alınmış önyükleme gerilemesinin neden olduğu masaüstü başlatma hatasını düzeltin.",
      "Çevrimdışı sözdizimi vurgulamayı ve yerel terminal desteğini korurken denetlenen macOS paketlenmemiş uygulama alanını yaklaşık %55 azaltın."
    ]
  },
  {
    "version": "0.2.10",
    "date": "2026-07-30",
    "highlights": [
      "Geliştirilmiş kontrollere sahip Codex/WorkBuddy tarzı konuşma üst çubuğu ekleyin.",
      "Daha iyi okunabilirlik için sohbet metnini ve işaretlemeli düzyazı stilini yenileyin.",
      "Çalışma paneli başlığını içerik menüsüyle birleştirin ve kenar çubuğu daraltmayı canlandırın.",
      "Daha temiz bir arayüz için araç başlatıcılarını tek bir açılır menüde birleştirin.",
      "Çalışma panelini genişletmek yerine sabit pencerenin içine yerleştirin.",
      "Üst çubuk kontrollerini cilalayın: yinelenenleri kaldırma geçişi, kontrolleri koruma, macOS hizalaması."
    ]
  },
  {
    "version": "0.2.8",
    "date": "2026-07-29",
    "highlights": [
      "Güncelleme istemleri ve Ayarlar artık yerelleştirilmiş sürüm notlarının tamamını açıyor.",
      "Çalışma paneli genişletme ve daraltma animasyonları daha akıcı görünüyor.",
      "Uzun konuşmalar, büyük boyutlu araç-sonuç gruplarını daha güvenilir şekilde sıkıştırır."
    ]
  },
  {
    "version": "0.2.7",
    "date": "2026-07-28",
    "highlights": [
      "İşaretleme yanıtları görüntüleri, sesleri ve videoları satır içi olarak işleyebilir.",
      "Uzak görüntüler güncellenmiş içerik güvenliği ilkesiyle görüntülenir.",
      "Medya işaretlemesi temizlendi, böylece yalnızca güvenli etiketlere izin verildi."
    ]
  },
  {
    "version": "0.2.6",
    "date": "2026-07-28",
    "highlights": [
      "Dönüş sınırı bağlamı kontrol noktaları, geçmişi gizlemeden uzun sohbetleri sıkıştırır.",
      "Önbelleğe alınmış transkriptler ve kararlı bir çerçeveyle daha sorunsuz konuşma geçişi.",
      "Yerleşik araçlar sabit genişliği korur, böylece sohbet çalışma panelinin yanında okunabilir kalır.",
      "Proje menüsü, sistem dosya yöneticinizdeki klasörü açabilir.",
      "Besteci bilgi istemi satırları artık önde gelen marka simgesini göstermiyor."
    ]
  },
  {
    "version": "0.2.5",
    "date": "2026-07-28",
    "highlights": [
      "Çalışma paneli gezinmesi, daha net bir araç rayıyla yeniden tasarlandı.",
      "Pencere yeniden boyutlandırma panel uyumlu olduğundan düzen tahmin edilebilir kalır.",
      "Akış oluşturma işlemleri daha hızlı etkileşim için yalıtılmıştır.",
      "Yeni akıl yürütme oturumları mümkün olduğunda varsayılan olarak maksimum düşünmeyi kullanır.",
      "Konuşma metni siz gönderdikten sonra en son iletiye sabitlenmiş halde kalır."
    ]
  },
  {
    "version": "0.2.4",
    "date": "2026-07-28",
    "highlights": [
      "Besteci çipleri, alt öğelerin tamamen görünür olmasını sağlar.",
      "Opus 5 desteği dahil daha yeni Claude modelleri için pi-ai güncellendi."
    ]
  },
  {
    "version": "0.2.3",
    "date": "2026-07-28",
    "highlights": [
      "Kabuk kopyası yerel ayarlarda sade kullanıcı dilinde yeniden yazıldı.",
      "Seçim, CJK etiketleri ve fareyle üzerine gelme hareketi cilalama.",
      "Çalışma paneli ve Ayarlar ışık yüzeyleri iyileştirildi.",
      "Ön sürüm yüklemeleri artık daha yeni kararlı GitHub sürümlerini keşfediyor."
    ]
  },
  {
    "version": "0.2.2",
    "date": "2026-07-27",
    "highlights": [
      "Resmi uzaktan katalog ve ayrıntı bölmeleri içeren eklenti pazarı.",
      "Yalıtılmış eklenti panelleri ve geçitli yüksek riskli API'ler.",
      "Projeler veya oturumlar oluşturmak için bölüm araç çubuklarına sağ tıklayın.",
      "Başlangıç ​​ekranı, daha yumuşak hareket ve i18n cilası.",
      "Çalışma paneli üst gezintisi, araçları açmak için sağ tıklamayı destekler."
    ]
  },
  {
    "version": "0.2.1",
    "date": "2026-07-27",
    "highlights": [
      "Çalışma paneli araçları görüşme başına korunur.",
      "İnceleme girişi, düzenlemeleri yapan oturumun kapsamına alınır."
    ]
  },
  {
    "version": "0.2.0",
    "date": "2026-07-27",
    "highlights": [
      "Kenar çubuğu, projeleri ve oturumları daha net görev durumuyla ayırır.",
      "Asistan yanıtlarını çatallayın veya düzenleyin; yalnızca simge içeren mesaj araç çubukları.",
      "Başarılı dosya düzenlemelerinden sonra çalışma alanı inceleme girişi.",
      "DevTools için klavye kısayol eşlemeleri ve geliştirici modu.",
      "pi model kataloğu, sağlayıcı modellerinin otoritesidir.",
      "Düşünme kontrolü, bestecideki modun yanında bulunur."
    ]
  },
  {
    "version": "0.1.1",
    "date": "2026-07-26",
    "highlights": [
      "İlk genel yayın: yerel öncelikli AI kodlama aracısı masaüstü istemcisi.",
      "Akış, düşünme düzeyleri ve model yönetimi içeren Sohbet ve Temsilci modları.",
      "İzin geçişi, terminal, tarayıcı ve git incelemesi içeren çalışma alanı araçları.",
      "Depolama, gizli diziler, oturumlar ve bildirimler için Rust ana bilgisayar çekirdeği.",
      "Eklenti temeli artı çift İngilizce / 简体中文 kullanıcı arayüzü.",
      "GitHub Sürümlerine göre güncelleme kontrolleri (desteklendiği yerlerde uygulama içi)."
    ]
  }
];
