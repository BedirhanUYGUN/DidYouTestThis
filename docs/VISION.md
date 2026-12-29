# Vizyon — DidYouTestThis

## 1. Problem Tanımı

Yazılım ekiplerinde ve dışarıdan proje teslim alımlarında *"Bu proje gerçekten test edilmiş mi?"* sorusu bugün büyük ölçüde yüzeysel **code coverage** yüzdeleriyle veya manuel kod incelemesiyle geçiştiriliyor. Oysa akademik ve endüstriyel bulgular net bir gerçeği gösteriyor:

- Tek başına code coverage, test setinin gerçek hata yakalama gücüyle yalnızca **düşük–orta düzeyde** korelasyona sahiptir (*Inozemtseva & Holmes, ICSE 2014*).
- Mevcut kodu okuyarak otomatik üretilen testler **test oracle problemine** düşer: kodun şu an yaptığı hatayı onaylayıp yeşil yakar (*Barr et al., IEEE TSE 2015*).
- Çoklu repo ve mikroservis mimarilerinde tekil fonksiyonlar test edilse bile **servisler arası paylaşılan veri, veritabanı şeması ve olay (event) sınırları** test dışı kalır (örn. *Ödeme servisinin abonelik durumunu güncellemesi ancak Login/Yetki servisinin bu durumu kontrol eden testinin olmaması*).
- Yavaş, kırılgan (over-mocked), sıra bağımlı veya kararsız (flaky) testler geliştirici güvenini ve CI/CD hızını eritir.

---

## 2. Ürün Vizyonu

**DidYouTestThis**, geliştiricilerin ve yazılım şirketlerinin kendi bilgisayarlarında (**local-first**) çalıştırabilecekleri, uçtan uca bir **Test Denetimi, Tamamlama, Optimizasyon ve Kanıtlı Benchmark Platformu**dur.

Platform, bir projeyi (tek repo, monorepo veya birbirine bağlı çoklu repolar) klasör/repo yolu üzerinden devralır ve üç aşamalı bir mühendislik döngüsü yürütür:

### Senaryo A — İzole Alım & Baseline (İlk Röntgen)
- Proje(ler) kullanıcının makinesine ve kurulu ortamlarına zarar vermeden, **kullanıcı onayıyla** izole sanal ortamda ayağa kaldırılır.
- Testler çalıştırılmadan önce **4 katmanlı ön güvenlik hunisinden** geçirilir; dış ağa, canlı servislere veya ortam dışına taşma riski olan testler kullanıcıya sorulur.
- Mevcut test seti bizzat çalıştırılır (Backend, DB, Web tarayıcı; ilerleyen fazda Mobil simülatör/emülatör) ve projenin mevcut test sağlığı somut sayılarla belgelenir.

### Senaryo B — "Ekip" (LEAD + Alt Ajanlar) ile Spec-First Analiz, Tamamlama ve Optimizasyon
- **Spec-First yaklaşım:** Önce spec ve karar dokümanları taranır; iş kuralları, kullanıcı rolleri (RBAC), use case'ler ve sistem durum geçişleri **uygulama kodundan değil** spec/dokümanlardan çıkarılır.
- **4 katmanlı sistem grafiği** üzerinden servisler, fonksiyonlar, DB tabloları, API/event kontratları ve mevcut testler arasındaki boşluklar (özellikle çapraz sınır boşlukları) haritalanır.
- Farklı LLM/CLI sağlayıcılarında (Claude Code, Codex, OpenCode, doğrudan API/yerel modeller) çalışabilen **LEAD ve uzman alt ajanlar** aynı odada (**Blackboard**) aktif iletişim kurarak:
  - Eksik iş kuralı, entegrasyon/sınır ve E2E testlerini **izole B-kolu kopyasında** üretir,
  - Mevcut yavaş, kararsız veya kırılgan testleri ve DB/CI akışını optimize eder,
  - Yakalanan gerçek uygulama hatalarını / spec ihlallerini **Ayrı Bug Vitrini**ne ayırır.

### Senaryo C — Çift Taraflı Kanıtlı Benchmark (A vs B)
- **A Kolu (Orijinal):** Kullanıcının mevcut test seti.
- **B Kolu (Optimize + Yeni):** Ekibin ürettiği ve optimize ettiği test seti.
- İki kol **aynı izole ortamda, tamamen deterministik Benchmark Motoru tarafından** koşturulur ve 6 boyutlu akademik karneyle yan yana kıyaslanır *(örn. "Eski PR 5 dk sürüyordu ve şu 4 kritik çapraz kuralı kaçırıyordu; yeni set 3 dk sürüyor / 7 dk sürüyor ama mutation skoru +%34 arttı ve 3 gerçek uygulama bug'ı yakalandı")*.

---

## 3. Hedef Kitle

- **Yazılım Geliştiriciler & Tech Lead'ler:** Kendi lokal makinelerinde test setinin gerçekten koruma sağlayıp sağlamadığını görmek, hızlandırmak ve eksiklerini tamamlamak isteyenler.
- **QA / Test Mühendisleri:** İş kuralları–test izlenebilirliğini (traceability), flaky/smell temizliğini ve çapraz servis test boşluklarını kanıtla yönetmek isteyenler.
- **Yazılım Şirketleri & CTO'lar:** Dışarıdan (ajans/freelancer) veya iç ekiplerden teslim alınan projeleri nesnel, tekrarlanabilir ve kanıtlı bir kabul denetiminden (acceptance audit) geçirmek isteyenler.

---

## 4. Kapsam Dışı (Bilinçli Kırmızı Çizgiler)

DidYouTestThis'in neyi **yapmayacağı** en az neyi yapacağı kadar nettir:
- Kullanıcının orijinal reposunda veya git branch'inde **otomatik kod/test değişikliği yapmaz, PR açmaz, branch push'lamaz**. Tüm bulgu, test yamaları ve raporlar kullanıcıya sunulur; aktarım kararı tamamen kullanıcıdadır.
- **Uygulama (production) kodunu değiştirmez / yamamaz.** Uygulamada gerçek bir bug veya spec ihlali bulursa bunu ayrı **Bug Vitrini**nde kanıtıyla raporlar.
- **Bulut tabanlı SaaS zorunluluğu yoktur.** Araç yerelde çalışır; kullanılan LLM/CLI kaynakları kullanıcının kendi seçtiği sağlayıcılardan ve kendi makinesinden yürür.
- **LLM yorumunu kesin metrik yerine koymaz.** Tüm skorlar, süreler, mutation sonuçları ve geçti/kaldı kararları deterministik motorun ürettiği doğrulanabilir kanıtlardan gelir.
