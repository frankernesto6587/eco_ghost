import { useLayoutEffect, useRef, useState } from 'react';
import { App, Button, Modal, Spin } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { QueryError } from '@/components/feedback';
import {
  changeOpenAIKey, onOpenAIContextChange, openAIEndpoint, readOpenAIStatus, takeOpenAIKey, type OpenAIStatus,
} from '@/services/assistantOpenAI.service';
import css from './AssistantSettings.module.css';

const actions = {
  create: { label: 'Guardar clave', confirm: 'Confirmar guardado', done: 'Se guardó la clave de OpenAI' },
  replace: { label: 'Reemplazar clave', confirm: 'Confirmar reemplazo', done: 'Clave reemplazada' },
  remove: { label: 'Quitar clave', confirm: 'Confirmar eliminación', done: 'Clave eliminada de Eco' },
};
type Action = keyof typeof actions;
const date = new Intl.DateTimeFormat('es-CU', { dateStyle: 'medium', timeStyle: 'short' });

export function AssistantOpenAI({ orgId, orgName, userId, busy, onChanging, onRefresh }: {
  orgId: string; orgName: string; userId: string; busy: boolean;
  onChanging: (pending: boolean) => void; onRefresh: () => Promise<unknown>;
}) {
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const safe = !!openAIEndpoint();
  const query = useQuery({
    queryKey: ['assistant-openai', orgId, userId],
    queryFn: ({ signal }) => readOpenAIStatus(orgId, userId, signal),
    enabled: open && safe, retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: 'always',
  });
  useLayoutEffect(() => () => {
    if (pending.current) {
      pending.current.abort();
      onChanging(false);
    }
  }, [onChanging]);

  const status = query.isSuccess && query.isFetchedAfterMount ? query.data : undefined;
  function submit(action: Action, value: string | null) {
    if (!status || pending.current || busy || query.isFetching) return;
    const request = new AbortController();
    pending.current = request;
    onChanging(true);
    void changeOpenAIKey(orgId, userId, status.version, value, request.signal).then(async (result) => {
      if (request.signal.aborted) return;
      await onRefresh();
      if (request.signal.aborted || result === 'cancelled') return;
      if (result === 'saved') message.success(actions[action].done);
      else if (result === 'conflict') message.warning('La clave cambió en otra sesión. Revisa su estado antes de continuar.');
      else if (result === 'denied') message.warning('Revisa tu sesión y los permisos de propietario. El cambio no se reenvió.');
      else if (result === 'invalid') message.error('Revisa el formato de la clave y los permisos del proyecto de OpenAI.');
      else message.warning('No se pudo confirmar el cambio. Revisa el estado de la clave antes de volver a intentarlo.');
    }).finally(() => {
      pending.current = null;
      if (!request.signal.aborted) onChanging(false);
    });
  }

  return (
    <details className={css.fold} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Clave de OpenAI</summary>
      {open && (!safe ? <p className={css.help}>Abre Eco y su API mediante HTTPS o en localhost para gestionar la clave.</p> :
        query.isError ? <QueryError message="No se pudo consultar la clave de esta organización." onRetry={() => query.refetch()} /> :
          !status ? <Spin size="small" /> :
            <KeyEditor key={JSON.stringify(status)} status={status} orgName={orgName}
              busy={busy || query.isFetching} submit={submit} />)}
    </details>
  );
}

function KeyEditor({ status, orgName, busy, submit }: {
  status: OpenAIStatus; orgName: string; busy: boolean; submit: (action: Action, value: string | null) => void;
}) {
  const [action, setAction] = useState<Action>();
  const [invalid, setInvalid] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const edit = status.configured ? 'replace' : 'create';
  const removing = action === 'remove';
  const clear = () => { if (field.current) field.current.value = ''; };
  useLayoutEffect(() => {
    if (!action) return;
    const unsubscribe = onOpenAIContextChange(cancel);
    window.addEventListener('pagehide', cancel);
    return () => {
      clear();
      unsubscribe();
      window.removeEventListener('pagehide', cancel);
    };
  }, [action]);

  function cancel() {
    clear();
    setInvalid(false);
    setAction(undefined);
  }
  function confirm() {
    if (!action || busy) return;
    const value = removing ? null : field.current && takeOpenAIKey(field.current);
    if (!removing && !value) {
      setInvalid(true);
      field.current?.focus();
      return;
    }
    cancel();
    submit(action, value ?? null);
  }
  return <>
    <div className={css.notice}>
      <strong>{orgName}</strong>
      <span className={css.status} data-enabled={status.active}>
        {status.active ? 'Clave en uso' : status.configured ? 'Clave guardada' : 'Sin clave'}
      </span>
      {status.updatedAt && <time dateTime={status.updatedAt}>Último cambio · {date.format(new Date(status.updatedAt))}</time>}
      {!status.ready && <div role="alert">El cifrado del servidor no está disponible. No puedes guardar una clave ahora.</div>}
      <div className={css.routeActions}>
        <Button type={status.configured ? 'default' : 'primary'} disabled={!status.ready || busy}
          onClick={() => setAction(edit)}>{actions[edit].label}</Button>
        {status.configured && <Button danger disabled={busy} onClick={() => setAction('remove')}>{actions.remove.label}</Button>}
      </div>
    </div>
    <p className={css.help}>
      {status.configured ? 'Elige los modelos en Ajustes de la organización.' :
        'Los modelos de OpenAI aparecerán en Ajustes de la organización cuando guardes la clave.'}
      {' '}OpenAI factura el consumo al proyecto de esta clave.
    </p>
    {action && <Modal className={css.modeDialog} open title={actions[action].label} cancelText="Cancelar"
      okText={actions[action].confirm} okButtonProps={{ danger: removing, disabled: busy }}
      onCancel={cancel} onOk={confirm}>
      <strong>{orgName}</strong>
      {removing ? <>
        <p>{status.active ? 'Se desactivará el asistente de esta organización porque utiliza OpenAI.' :
          'Si el asistente utiliza OpenAI al quitar la clave, se desactivará en esta organización.'}</p>
        <p>También te recomendamos revocar la clave en OpenAI. Eliminarla en Eco solo la quita de esta organización.</p>
      </> : <>
        {action === 'replace' && <p>Se sustituirá la clave actual. Si hay modelos de OpenAI elegidos, cada usuario deberá renovar su consentimiento.</p>}
        <p>Usa una clave de proyecto o cuenta de servicio con permiso para enviar solicitudes POST a
          {' '}<code>/v1/audio/transcriptions</code> y <code>/v1/chat/completions</code>.</p>
        <label className={css.keyLabel}>Nueva clave de OpenAI
          <input ref={field} type="password" className={`ant-input ${css.keyInput}`} autoComplete="off"
            autoCapitalize="none" autoCorrect="off" spellCheck={false} data-1p-ignore data-lpignore="true"
            placeholder="sk-proj-… o sk-svcacct-…" disabled={busy} aria-invalid={invalid}
            onInput={() => setInvalid(false)} />
        </label>
        {invalid && <p role="alert">Pega la clave completa, sin espacios. Debe empezar por sk-proj- o sk-svcacct-.</p>}
        <p>Eco la guardará cifrada y no volverá a mostrarla.</p>
      </>}
    </Modal>}
  </>;
}
