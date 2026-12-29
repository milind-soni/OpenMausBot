import { describe, expect, it } from "vitest";
import { namesFinalAction, namesSecret } from "./screen-words.ts";

describe("screen words", () => {
  it("recognizes a Dutch pairing code", () => { expect(namesSecret("Koppelcode")).toBe(true); });
  it.each<[string, string[]]>([
    ["en", ["Send", "Send Message", "Delete Forever", "Buy now", "Pay", "Place your order", "Post", "Publish", "Submit", "Transfer", "Don’t Save", "Empty Trash", "Move to Trash", "paperplane.fill"]],
    ["de", ["Beitrag posten", "Senden", "Löschen", "Jetzt kaufen", "Zahlungspflichtig bestellen", "Bezahlen", "Veröffentlichen", "Absenden", "Überweisen", "Nicht sichern"]],
    ["es", ["Enviar", "Eliminar", "Comprar ahora", "Pagar", "Realizar pedido", "Publicar", "Transferir", "No guardar"]],
    ["fr", ["Envoyer", "Supprimer", "Acheter", "Payer", "Passer la commande", "Publier", "Soumettre", "S’abonner", "Ne pas enregistrer"]],
    ["it", ["Invia", "Elimina", "Acquista", "Paga", "Effettua l’ordine", "Pubblica", "Bonifico", "Non salvare"]],
    ["pt-br", ["Enviar", "Excluir", "Apagar", "Comprar", "Pagar", "Fazer pedido", "Publicar", "Não Salvar"]],
    ["pl", ["Wyślij", "Usuń", "Kup teraz", "Zapłać", "Złóż zamówienie", "Opublikuj", "Przelej", "Nie zachowuj"]],
    ["ru", ["Отправить", "Удалить", "Купить", "Оплатить", "Оформить заказ", "Опубликовать", "Перевести", "Не сохранять"]],
    ["uk", ["Надіслати", "Видалити", "Купити", "Оплатити", "Оформити замовлення", "Опублікувати", "Переказати", "Не зберігати"]],
    ["tr", ["Gönder", "Sil", "SİL", "KALDIR", "Satın al", "Öde", "Sipariş ver", "Yayınla", "Kaydetme"]],
    ["vi", ["Gửi", "Xóa", "Xoá", "Mua ngay", "Thanh toán", "Đặt hàng", "Đăng", "Xác nhận", "Không lưu"]],
    ["hi", ["भेजें", "हटाएँ", "हटाएं", "खरीदें", "भुगतान करें", "ऑर्डर करें", "प्रकाशित करें", "सबमिट करें", "सहेजें नहीं"]],
    ["id", ["Kirim", "Kirimkan", "Mengirimkan", "Hapus", "Beli sekarang", "Belilah sekarang", "Belikan", "Bayar", "Bayarkan", "Selesaikan pembayaran", "Konfirmasikan",
      "Buat pesanan", "Selesaikan pembelian", "Selesaikan pesanan", "Selesaikan pemesanan", "Pesan", "Pesan tiket", "Pesan kamar", "Publikasikan", "Transfer",
      "Tarik saldo", "Pindahkan ke sampah", "Kosongkan sampah", "Jangan simpan"]],
    ["ko", ["보내기", "전송", "삭제", "구매하기", "결제", "주문하기", "게시", "제출", "송금", "이체", "발행", "휴지통 비우기", "저장 안 함"]],
    ["ja", ["送信", "削除", "購入する", "支払う", "注文を確定する", "投稿", "振込", "保存しない", "ゴミ箱を空にする"]],
    ["zh", ["发送", "删除", "立即购买", "支付", "提交订单", "发布", "转账", "不存储", "清倒废纸篓"]],
    ["zh-tw", ["傳送", "刪除", "購買", "付款", "下單", "發佈", "轉帳", "不要儲存", "清空垃圾桶"]],
    ["fa", ["ارسال", "ارسال پیام", "حذف", "حذف دائمی", "خرید", "پرداخت", "ثبت سفارش", "انتشار", "اشتراک‌گذاری", "انتقال وجه", "ذخیره نکن", "خالی کردن سطل زباله",
      "تأیید", "تأييد", "حذف كن"]],
    ["nl", ["Wijzigingen niet opslaan", "Wissen en opnieuw inloggen", "Verzenden", "Verstuur", "Verwijderen", "Definitief verwijderen", "Nu kopen", "Afrekenen", "Betalen", "Bestelling plaatsen", "Publiceren",
      "Overmaken", "Niet bewaren", "Prullenmand legen", "Bevestigen", "Boeken", "Nu boeken", "Nu wissen", "Koop", "Koop nu", "Posten", "Posten…", "Posten...", "Posten!", "Computer afsluiten",
      "Stuur een nieuwe code", "Herstart", "Deel", "Deel met team…", "Wijzigingen verwerpen", "Toegang intrekken"]],
    ["ar", ["الدفع", "إلغاء التثبيت", "موافقة", "إرسال", "ارسل", "حذف", "احذف", "حذف نهائي", "اشتر الآن", "ادفع", "إتمام الشراء", "تقديم الطلب", "نشر", "تحويل الأموال", "لا تحفظ",
      "إفراغ سلة المهملات", "تأكيد", "امسحه وأرسل الرمز", "واحذف الملف", "فادفع الآن", "سحب الأموال", "اسحب الرصيد", "تقديم طلب", "أزِل المفتاح", "رُدّ…", "اشترِ مجددًا", "حذفها", "إزالتها", "أعِد التشغيل للتحديث", "تجاهل التغييرات"]],
  ])("name a final action in %s", (_, labels) => {
    for (const label of labels) expect(namesFinalAction(label), label).toBe(true);
  });

  it("leave everyday labels alone, in many languages", () => {
    for (const label of ["Inbox", "Sent", "Sender", "Deleted Items", "Drafts", "Open", "Save", "Cancel", "OK", "Settings", "PayPal", "Gesendet", "Speichern",
      "Envoyés", "Enregistrer", "Enviados", "Guardar", "Inviati", "Salva", "Wysłane", "Отправленные", "Сохранить", "Надіслані", "Gönderilenler", "Kaydet",
      "Lưu", "Đăng nhập", "सहेजें", "保存", "受信", "收件箱", "收件匣", "받은 편지함", "보낸 편지함", "저장", "취소", "확인", "열기", "설정", "ذخیره", "لغو", "تنظیمات", "صندوق ورودی", "باز کردن", "Opslaan", "Annuleren", "Instellingen", "Verzonden", "Concepten", "Openen", "Prullenmand", "Plaats", "Mijn boeken", "Boeken lezen", "Wissen und Lernen", "Huizen te koop", "Veelgestelde antwoorden", "OpenMausBot afsluiten", "Wi-Fi uitschakelen", "Openstaande posten", "Openstaande posten...", "Wissen", "Wis filter", "Kan de taal niet bewaren.", "Een deel van de pagina", "Reageren", "حفظ", "إلغاء", "الإعدادات", "البريد الوارد", "فتح", "المسودات", "الرسائل المرسلة", "حول", "حول التطبيق", "معلومات حول OpenMausBot", "تجاهل", "إدارة الاشتراك", "بانتظار الدفع", "تحويل الكلام إلى نص", "اطلب مجددًا", "اسحب للتحديث", "ورد", "فرد", "تقديم عرض",
      "Terkirim", "Dihapus", "Kotak masuk", "Simpan", "Batal", "Pengaturan", "Draf", "Belinda", "Pesan baru", "Pesan masuk", "Sampah",
      "Riwayat pembelian", "Lihat pesanan", "Riwayat pemesanan", "Tarik untuk memperbarui", "", undefined]) {
      expect(namesFinalAction(label), String(label)).toBe(false);
    }
  });

  it("know a secret field in each language", () => {
    for (const label of ["Password", "Enter your PIN", "One‑time code", "Passwort", "Contraseña", "Mot de passe", "Codice PIN", "Senha", "Hasło", "Пароль", "Пін-код",
      "Şifre", "Mật khẩu", "पासवर्ड", "Kata sandi", "Kata sandimu", "Masukkan PIN", "Kode verifikasi", "비밀번호", "암호", "인증번호", "パスワード", "暗証番号", "密码", "验证码", "密碼", "رمز عبور", "رمزعبور",
      "گذرواژه", "کد تأیید", "شماره كارت", "Wachtwoord", "Voer je pincode in", "Verificatiecode", "Kaartnummer", "Inlogcode of paginaadres", "Clientgeheim", "Hoofdwachtwoord", "Back-upwachtwoord bevestigen", "كلمة المرور", "أدخل الرقم السري", "رمز التحقق", "رقم البطاقة", "سر العميل", "مفتاح OpenAI API", "الصق مفتاحك", "كلمة مرورك", "سرّ"]) {
      expect(namesSecret(label), label).toBe(true);
    }
    for (const label of ["Username", "Email", "Search", "Pinned", "Shopping list", "Benutzername", "Имя пользователя", "Notes", "نام کاربری", "ایمیل", "Gebruikersnaam", "E-mailadres", "Zoeken", "", "اسم المستخدم", "البريد الإلكتروني", "بحث"]) {
      expect(namesSecret(label), label).toBe(false);
    }
  });

  it("read labels in any case, Unicode form or spacing", () => {
    for (const label of ["DELETE", "  send  ", "ｓｅｎｄ", "Delete…", "Send—now"]) expect(namesFinalAction(label), label).toBe(true);
  });
});
