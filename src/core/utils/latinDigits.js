'use strict';

/** Arabic and Persian digits as 0-9 ("١٥" → "15"): an Arabic keyboard types them, and most names, codes and phones hold the others. */
const latinDigits = (text) =>
  String(text)
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0));

module.exports = latinDigits;
