'use strict';

/**
 * Arabic written in Latin letters, the way it is typed in Egypt ("ساعة" →
 * "sa3a"), and accents dropped ("café" → "cafe"), for an address made from a
 * name. Arabic writes no short vowels, so the result reads like shorthand
 * ("قميص كتان" → "qmys ktan"): still the product's own word in its link, where
 * every Arabic name used to come out as "product", "product-2"…
 */
const LETTERS = {
  ا: 'a', أ: 'a', إ: 'e', آ: 'a', ٱ: 'a', ب: 'b', ت: 't', ث: 'th', ج: 'g', ح: 'h', خ: 'kh', د: 'd', ذ: 'z', ر: 'r', ز: 'z',
  س: 's', ش: 'sh', ص: 's', ض: 'd', ط: 't', ظ: 'z', ع: '3', غ: 'gh', ف: 'f', ق: 'q', ك: 'k', ل: 'l', م: 'm', ن: 'n', ه: 'h',
  ة: 'a', و: 'w', ؤ: 'o', ي: 'y', ى: 'a', ئ: 'e', ء: '', پ: 'p', چ: 'ch', ڤ: 'v', گ: 'g', ک: 'k', ی: 'y',
};

function latinLetters(text) {
  return String(text)
    .normalize('NFC')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '') // vowel marks and the stretching dash
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0))
    .replace(/[\u0621-\u06CC]/g, (c) => (LETTERS[c] === undefined ? c : LETTERS[c]))
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

module.exports = latinLetters;
