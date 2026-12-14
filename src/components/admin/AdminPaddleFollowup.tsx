import { useState } from 'react';
import { Mail } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { supabase } from '@/integrations/supabase/client';
import { toast } from '@/lib/sonner-toast';

type Report = {
  dry_run: boolean;
  due_now: number;
  first_notice_sent?: number;
  skipped: Record<string, number>;
  sent?: number;
  failed?: number;
  stopped?: string | null;
  error?: string;
};

const SKIP: Record<string, [string, string]> = {
  has_creem: ['já subscreveu na Creem', 'already on Creem'],
  active_override: ['Pro atribuído à mão', 'manual Pro'],
  unsubscribed: ['cancelou os emails', 'unsubscribed'],
  no_email: ['sem email', 'no email'],
  already_sent: ['já recebeu este email', 'already got this email'],
  already_sending: ['envio em curso', 'send in progress'],
  already_failed: ['envio anterior falhou', 'earlier send failed'],
};

/**
 * Second Paddle transition email (PADDLE_TRANSITION_FOLLOWUP). Simulate first; sending takes a second
 * click and passes the simulated count, which the server must match before it sends anything.
 */
export function AdminPaddleFollowup({ isEnglish }: { isEnglish: boolean }) {
  const [report, setReport] = useState<Report | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const t = (pt: string, en: string) => (isEnglish ? en : pt);

  const call = async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke('paddle-transition-email', { body });
      if (error || !data) { toast.error(t('Não foi possível contactar o servidor.', 'Could not reach the server.')); return null; }
      return data as Report;
    } finally {
      setBusy(false);
    }
  };

  const simulate = async () => {
    setConfirming(false);
    const r = await call({ campaign: 'followup' });
    if (r) setReport(r);
  };

  const send = async () => {
    if (!report) return;
    const r = await call({ campaign: 'followup', action: 'send', dry_run: false, expect: report.due_now });
    setConfirming(false);
    if (!r) return;
    setReport(r);
    if (r.error === 'disabled') toast.error(t('Envio desligado: PADDLE_FOLLOWUP_EMAILS_ENABLED não está a true.', 'Sending is off: PADDLE_FOLLOWUP_EMAILS_ENABLED is not true.'));
    else if (r.error === 'count_mismatch') toast.error(t('O número de destinatários mudou. Simula outra vez.', 'The recipient count changed. Simulate again.'));
    else if (r.error) toast.error(r.error);
  };

  const skipped = Object.entries(report?.skipped ?? {});
  const canSend = !!report && report.dry_run && !report.error && report.due_now > 0;

  return (
    <Card className="mt-6">
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Mail className="h-5 w-5" /> {t('Seguimento Paddle (FOUNDER50)', 'Paddle follow-up (FOUNDER50)')}</CardTitle>
        <CardDescription>
          {t('Segundo email só para quem recebeu o primeiro aviso de transição. Simula antes de enviar; cada conta recebe no máximo um.',
            'Second email only to accounts that got the first transition notice. Simulate before sending; each account gets at most one.')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy} onClick={simulate}>{t('Simular', 'Simulate')}</Button>
          {canSend && !confirming && (
            <Button disabled={busy} onClick={() => setConfirming(true)}>{t(`Enviar a ${report!.due_now}`, `Send to ${report!.due_now}`)}</Button>
          )}
          {canSend && confirming && (
            <Button variant="destructive" disabled={busy} onClick={send}>
              {t(`Confirmar envio de ${report!.due_now} emails`, `Confirm sending ${report!.due_now} emails`)}
            </Button>
          )}
        </div>
        {report && (
          <div className="space-y-1 text-muted-foreground">
            {report.dry_run ? (
              <p>{t(`Por enviar: ${report.due_now}`, `Due: ${report.due_now}`)}
                {report.first_notice_sent !== undefined && t(` (de ${report.first_notice_sent} que receberam o primeiro email)`, ` (of ${report.first_notice_sent} who got the first email)`)}</p>
            ) : (
              <p>{t(`Enviados: ${report.sent ?? 0} · falhados: ${report.failed ?? 0}`, `Sent: ${report.sent ?? 0} · failed: ${report.failed ?? 0}`)}
                {report.stopped ? t(` · parado pelo limite do Resend (${report.stopped})`, ` · stopped by Resend rate limit (${report.stopped})`) : ''}</p>
            )}
            {skipped.length > 0 && (
              <p>{t('Excluídos: ', 'Excluded: ')}{skipped.map(([k, n]) => `${n} ${(SKIP[k] ?? [k, k])[isEnglish ? 1 : 0]}`).join(' · ')}</p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
