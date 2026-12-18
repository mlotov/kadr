/* ESM-обёртка над codec.js (SS6 и старые форматы SS1–SS5).
   codec.js — самодостаточный UMD-скрипт: при подключении выставляет
   globalThis.SSCodec. Здесь мы просто импортируем его и отдаём наружу. */
import './codec.js';

export const SSCodec = globalThis.SSCodec;
export default SSCodec;
