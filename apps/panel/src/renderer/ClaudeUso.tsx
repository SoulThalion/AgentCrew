import { useEffect, useState } from 'react';
import { formatResetIn, resetTooltip } from './resetCountdown';

type Props = {
  cinco: string;
  semana: string;
  resetCinco: string;
  resetSemana: string;
  marginTop: number;
};

/** Footer Claude: uso 5 h / semanal + cuánto falta para renovarse. */
export function ClaudeUso({ cinco, semana, resetCinco, resetSemana, marginTop }: Props) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);

  const row = (label: string, iso: string, color: string, title: string, mt: number) => {
    const falta = formatResetIn(iso, now);
    const tip = [title, resetTooltip(iso)].filter(Boolean).join(' · ');
    return (
      <div style={{ color, marginTop: mt }} title={tip}>
        {label}
        {falta && (
          <span style={{ fontSize: 9, opacity: 0.75, marginLeft: 3 }}>{falta}</span>
        )}
      </div>
    );
  };

  return (
    <div title="Consumo Claude" style={{ marginTop }}>
      {row(cinco, resetCinco, '#E8956B', 'Claude · Ventana de 5 horas', 0)}
      {row(semana, resetSemana, '#D4A27F', 'Claude · Semanal', 1)}
    </div>
  );
}
