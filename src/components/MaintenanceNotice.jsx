import { useEffect, useState } from 'react';

// Keep the notice visible for one hour after the scheduled start.
const noticeEndsAt = Date.parse('2026-12-10T06:10:00Z');

export default function MaintenanceNotice({ language }) {
  const [visible, setVisible] = useState(() => Date.now() < noticeEndsAt);

  useEffect(() => {
    if (!visible) return undefined;
    const timer = window.setTimeout(() => setVisible(false), Math.max(0, noticeEndsAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [visible]);

  if (!visible) return null;

  return (
    <aside className="maintenance-notice" aria-label={language === 'es' ? 'Aviso de mantenimiento' : 'Maintenance notice'}>
      {language === 'es' ? (
        <>
          <strong>Mantenimiento programado de PortFlow</strong>
          <span>El miércoles 9 de diciembre a las 11:10 p. m. (hora de Chicago), Render realizará mantenimiento. PortFlow no estará disponible durante unos minutos. Guarda tus cambios antes de esa hora.</span>
        </>
      ) : (
        <>
          <strong>Scheduled PortFlow maintenance</strong>
          <span>On Wednesday, December 9 at 11:10 p.m. Chicago time (CST), Render will perform maintenance. PortFlow will be unavailable for a few minutes. Save your changes before maintenance begins.</span>
        </>
      )}
    </aside>
  );
}
