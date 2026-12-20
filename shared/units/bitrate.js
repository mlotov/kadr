/* Единицы измерения битрейта в одном месте.

   Внутри приложения битрейт всегда хранится в бит/с (bps): так его
   принимает maxBitrate у RTCRtpSender и так его отдаёт getStats().
   Интерфейс показывает Мбит/с. Раньше преобразование делалось вручную
   в разных местах — отсюда ошибки «30 Мбит/с вместо 30 бит/с». */

export const BPS_PER_MBPS = 1_000_000;

/* Бит/с → Мбит/с (число, не строка). */
export function bpsToMbps(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n / BPS_PER_MBPS;
}

/* Мбит/с → бит/с (целое). */
export function mbpsToBps(mbps) {
  const n = Number(mbps);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * BPS_PER_MBPS);
}

/* Готовая строка для интерфейса: «6.0 Мбит/с», «850 кбит/с», «нет данных». */
export function formatBitrate(bps, { unknown = 'нет данных' } = {}) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return unknown;
  if (n >= BPS_PER_MBPS) return (n / BPS_PER_MBPS).toFixed(1) + ' Мбит/с';
  return Math.round(n / 1000) + ' кбит/с';
}

/* Разбор введённого пользователем значения.
   Принимает «5000000», «5», «5 Мбит/с», «500 кбит/с».
   Возвращает бит/с или 0 для пустого/некорректного значения.
   Число без единицы трактуется как Мбит/с — так работает поле ввода. */
export function parseBitrate(value, { bareUnit = 'mbps' } = {}) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return bareUnit === 'bps' ? Math.round(value) : mbpsToBps(value);
  }
  const text = String(value == null ? '' : value).trim().toLowerCase().replace(',', '.');
  if (!text) return 0;
  const m = text.match(/^([0-9]*\.?[0-9]+)\s*(mbps|mbit\/s|мбит\/с|мб\/с|mbit|кbps|kbps|kbit\/s|кбит\/с|kbit|bps)?$/);
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const unit = m[2] || (bareUnit === 'bps' ? 'bps' : 'mbps');
  if (unit === 'bps') return Math.round(n);
  if (/^(k|к)/.test(unit)) return Math.round(n * 1000);
  return mbpsToBps(n);
}
