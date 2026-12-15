# Дизайн-система счёта и предложения (PDF) — утверждено владельцем 15.12.2026

Эталон: `reference-faktura.pdf` (счёт 1 RealMar → Team Fiori) и макет `reference-mock.png`.
Любая правка шаблона (`src/common/pdf/document-pdf.ts`, `src/invoices/templates/*`, `src/offers/templates/*`)
сверяется с эталоном наложением; расхождение позиций > 3 px = брак. Снапшот-тесты
(`src/invoices/se-pdf-snapshot.spec.ts`) обновлять только осознанно.

## Шрифт
- Liberation Sans Regular/Bold вшиты в PDF (`assets/fonts/`, `embedPdfFonts()`), стек
  `"Liberation Sans", Helvetica, Arial, sans-serif`. Без вшитого шрифта на сервере будет DejaVu — брак.

## Раскладка (A4 = 794 css px, поля 16 мм симметрично)
1. Шапка: логотип слева в рамке ≤ 165×45 px (широкий не сдвигает колонки);
   «Faktura» 30 px bold с x≈306; под ним получатель bold 14 px; справа «Sida 1(1)», под ним
   Fakturadatum / Fakturanr / OCR.
2. Строка реквизитов: слева Kundnr, Er referens, Ert ordernr, Ert VAT-nummer (пустые скрываются);
   справа Vår referens, Betalningsvillkor, Förfallodatum. Длинное значение справа растёт влево, не в поле.
3. Таблица строк: Art.nr · Benämning · Lev ant · Enhet · À-pris · Summa, только горизонтальные линии,
   фиксированные ширины колонок.
4. Текстовые строки: переносы строк сохраняются; списки — «Заголовок пакета – цена» жирным, ниже
   пункты «•», пустая строка между блоками. Никаких сплошных абзацев.
5. Итоги внизу страницы над подвалом: QR «Skanna för att betala» слева (Bankgiro, Plusgiro или
   обычный счёт BBAN), Exkl. moms / Moms / Totalt / ATT BETALA (18 px), ниже строка Moms по ставкам.
6. Подвал 4 колонки фиксированной сетки: Adress · Telefon/E-post/Webbadress · Bankgiro|Plusgiro|Företagskonto ·
   Organisationsnr/Momsreg. nr/F-skatt. Пустые подписи скрываются.

## Данные
- Черновик всегда берёт актуальные реквизиты фирмы и логотип из профиля; отправленный счёт — снимок.
- Компания без Bankgiro/Plusgiro → подпись «Företagskonto».
- RealMar: логотип «Realmar AB / Allt inom IT, från idé till drift» (`~/OneDrive/RealMar/RealMar-AB-logo-slogan.png`),
  телефон 08-446 821 58.

## Перед сдачей любой правки
- Рендер: обычный счёт, широкий логотип, 3 страницы, предложение, кредит-счёт, норвежский вариант.
- Jest `src/invoices src/offers src/common` зелёный.
