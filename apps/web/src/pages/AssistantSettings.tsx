import { AssistantImprovements } from './AssistantImprovements';
import { useState } from 'react';
import { App, Button, Checkbox, Form, Input, Modal, Popconfirm, Select, Spin, Switch } from 'antd';
import { Bot, Plus, RefreshCw, X } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { isAxiosError, isCancel } from 'axios';
import { assertRecipient } from '@/services/api';
import { CalculationInput } from '@/components/common/CalculationInput';
import { QueryError } from '@/components/feedback';
import { usePermissions } from '@/hooks/usePermissions';
import {
  alertDestinations, aliasesRecord, assistantAccess, assistantConfig, assistantLimits, assistantNumber,
  canManageRoutes, routeMode, routeName,
  type AssistantLimit, type ConfigDraft, type PreferencesDraft, type TelegramLink,
} from '@/lib/assistantSettings';
import { formatScaled, type NumberDraft } from '@/lib/calculation';
import { formatRelativeDate } from '@/lib/formatters';
import {
  assistantService, type AssistantPreferences, type AssistantRoute, type AssistantSettingsData, type AssistantStage,
} from '@/services/assistant.service';
import { useAuthStore } from '@/store/auth.store';
import s from './Settings.module.css';
import css from './AssistantSettings.module.css';
import { AssistantAlerts } from './AssistantAlerts';
import { AssistantOpenAI } from './AssistantOpenAI';

const stageNames = { speech: 'Transcripción', interpret: 'Interpretación' };
const stages: AssistantStage[] = ['speech', 'interpret'];
const dollars = (micros: number) => `${formatScaled(micros, 6)} USD`;
const modelName = (m: AssistantSettingsData['models'][number]) => `${m.model} · ${m.host}`;

type SettingsProps = { data: AssistantSettingsData; busy: boolean };
type Change =
  | { kind: 'config'; values: ConfigDraft }
  | { kind: 'preferences'; values: AssistantPreferences }
  | { kind: 'mode'; id: string; dedicated: boolean }
  | { kind: 'direct'; enabled: boolean }
  | { kind: 'revoke'; id: string };

export function AssistantSettings({ linked }: { linked: TelegramLink }) {
  const org = useAuthStore((state) => state.currentOrg);
  const userId = useAuthStore((state) => state.user?.id);
  const { canWrite } = usePermissions();
  if (!canWrite || !org || !userId) return null;
  return <Panel key={`${org.id}-${userId}-${org.role}`} linked={linked} orgId={org.id} orgName={org.name} userId={userId} role={org.role} />;
}

function Panel({ linked, orgId, orgName, userId, role }: {
  linked: TelegramLink; orgId: string; orgName: string; userId: string; role: string;
}) {
  const { message } = App.useApp();
  const client = useQueryClient();
  const [changingKey, setChangingKey] = useState(false);
  const queryKey = ['assistant-settings', orgId, userId, role, linked];
  const query = useQuery({
    queryKey,
    enabled: linked !== 'loading',
    queryFn: ({ signal }) => {
      assertRecipient(orgId, userId);
      return assistantService.settings(signal);
    },
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: 'always',
  });
  const data = query.isSuccess && query.isFetchedAfterMount ? query.data : undefined;
  const access = data && assistantAccess(data, userId, linked);
  const destinations = data && access?.active ? alertDestinations(data) : [];
  const refresh = () => Promise.all([
    client.invalidateQueries({ queryKey: ['assistant-settings', orgId, userId] }),
    client.invalidateQueries({ queryKey: ['assistant-openai', orgId, userId] }),
  ]);
  const save = useMutation({
    mutationFn: async (change: Change) => {
      assertRecipient(orgId, userId);
      if (!data || !access) throw new Error('Ajustes no disponibles');
      if (change.kind === 'direct') {
        if (!access.canToggleDirect || change.enabled === access.direct) throw new Error('Revisa el acceso del chat directo.');
        const updated = await assistantService.setDirect(change.enabled, data.consentVersion);
        if (updated.enabled !== change.enabled) throw new Error('Chat directo sin confirmar');
        return;
      }
      if (change.kind === 'mode' || change.kind === 'revoke') {
        const route = data.routes.find((r) => r.id === change.id);
        if (!route || !canManageRoutes(role, data.admin)) throw new Error('No puedes cambiar este destino.');
        if (change.kind === 'revoke') return assistantService.revoke(change.id);
        const updated = await assistantService.setRouteMode(change.id, change.dedicated);
        if (updated.dedicated !== change.dedicated) throw new Error('Modo no confirmado');
        return;
      }
      if (change.kind === 'config') return assistantService.configure(assistantConfig(change.values));
      return assistantService.preferences({
        ...change.values, consentVersion: data.consentVersion,
      });
    },
    onSuccess: async (_, action) => {
      await refresh();
      if (action.kind === 'mode') {
        message.success('Modo actualizado. Cada usuario deberá renovar su consentimiento.');
      } else if (action.kind === 'direct') {
        message.success(action.enabled ? 'Chat directo activado' : 'Chat directo desactivado');
      } else {
        message.success(action.kind === 'revoke' ? 'Acceso revocado' : 'Ajustes guardados');
      }
    },
    onError: async (e, action) => {
      if (isCancel(e)) return;
      if (action.kind === 'direct' && action.enabled && isAxiosError(e) && e.response?.status === 409) {
        await refresh();
        message.warning('Comprueba tu consentimiento. Si ya usas el chat directo en otra organización, desactívalo allí primero.');
      } else if (isAxiosError(e) && [403, 404, 409].includes(e.response?.status ?? 0)) {
        await refresh();
        message.warning('Los permisos o los ajustes cambiaron. Revísalos antes de continuar.');
      } else if (action.kind === 'direct' || action.kind === 'mode') {
        await refresh();
        message.error(action.kind === 'direct' ? 'No se pudo confirmar el cambio. Revisa el estado de tu chat directo.' :
          'No se pudo confirmar el cambio. Revisa el modo actual del grupo o tema.');
      } else {
        message.error('No se pudo guardar. Revisa los modelos, los límites y los permisos.');
      }
    },
  });
  const busy = query.isFetching || save.isPending || changingKey;
  return (
    <section className={s.section} aria-labelledby="assistant-title">
      <div className={s.sectionHead}>
        <span className={s.sectionIcon}><Bot size={18} /></span>
        <h2 className={s.sectionTitle} id="assistant-title">Asistente de Telegram</h2>
        <Button className={css.refresh} type="text" aria-label="Actualizar ajustes y consumo" icon={<RefreshCw size={15} />}
          loading={busy || linked === 'loading'} onClick={() => {
            void client.invalidateQueries({ queryKey: ['telegram-status', userId] });
            void refresh();
          }} />
      </div>
      {query.isError ? <QueryError message="No se pudieron cargar los ajustes del asistente." onRetry={() => query.refetch()} /> :
        !data || !access ? <Spin /> : (
          <>
            <div className={css.status} data-enabled={access.active}>{access.status}</div>
            <p className={css.help}>
              Puedes escribir al bot en privado al activar el chat directo en tus preferencias.
              En grupos y temas normales, menciona al bot, usa <code>/ia</code> o responde a uno de sus mensajes.
              En modo dedicado, procesa todos los textos y audios que recibe de usuarios autorizados con consentimiento vigente.
              Confirmar un formulario envía la propuesta a <Link to="/approvals">Aprobaciones</Link>. Solo una aprobación manual mueve el dinero.
            </p>
            {!data.ready && data.admin && <p className={css.help}>Revisa la configuración del bot y del asistente en el servidor.</p>}
            {role === 'OWNER' && data.admin === true && (
              <AssistantOpenAI orgId={orgId} orgName={orgName} userId={userId} busy={busy}
                onChanging={setChangingKey} onRefresh={refresh} />
            )}
            {data.admin && (
              <details className={css.fold}>
                <summary>Ajustes de la organización</summary>
                <OrganizationForm key={JSON.stringify(data.config)} data={data} busy={busy}
                  onSave={(values) => save.mutate({ kind: 'config', values })} />
              </details>
            )}
            <details className={css.fold}>
              <summary>Grupos y temas autorizados · {data.routes.length}</summary>
              {canManageRoutes(role, data.admin) && <p className={css.help}>
                Genera el comando <code>/conectar</code> en <Link to="/organization">Organización</Link> y envíalo en el grupo o tema elegido.
                {' '}Reserva el modo dedicado para conversaciones financieras. Cambiar el modo obliga a renovar el consentimiento.
              </p>}
              {!data.routes.length && <p className={css.help}>No hay temas autorizados para tu cuenta.</p>}
              {data.routes.map((route) => (
                <RouteRow key={`${route.id}:${data.consentVersion}:${route.dedicated === true}`} route={route}
                  owner={canManageRoutes(role, data.admin)} busy={busy}
                  onMode={(dedicated) => save.mutate({ kind: 'mode', id: route.id, dedicated })}
                  onRevoke={() => save.mutate({ kind: 'revoke', id: route.id })} />
              ))}
            </details>
            <details className={css.fold} open={access.canConsent && (!access.consented || !access.active)}>
              <summary>Mis preferencias y privacidad</summary>
              <DirectChat key={`${data.consentVersion}:${access.direct}`} orgName={orgName}
                access={access} busy={busy} onChange={(enabled) => save.mutate({ kind: 'direct', enabled })} />
              <PersonalForm key={JSON.stringify([data.consentVersion, data.personal])} data={data} busy={busy}
                canConsent={access.canConsent} onSave={(values) => save.mutate({ kind: 'preferences', values })} />
            </details>
            {destinations.length > 0 && (
              <AssistantAlerts key={JSON.stringify([data.consentVersion, destinations])} destinations={destinations} orgId={orgId} userId={userId} />
            )}
            <details className={css.fold}>
              <summary>Consultas guardadas en Telegram</summary>
              <p className={css.help}>
                Puedes continuar una consulta durante 15 minutos. Si preguntas por el gasto del mes pasado
                convertido a USD y luego dices «¿Y este, por cuánto voy?», Eco calcula el gasto de este mes
                hasta hoy en USD. Usa <code>/olvidar</code> para borrar el contexto temporal.
              </p>
              <p className={css.help}>
                Cada consulta es personal y pertenece a una organización y a un chat, grupo o tema.
                Eco guarda los filtros y el período. Al repetirla, calcula el resultado con los datos actuales.
              </p>
              <div className={css.notice}>
                <div><code>/guardar mensual</code> guarda tu última consulta completa compatible con el nombre «mensual».</div>
                <div><code>/consulta mensual</code> la repite. También puedes decir «repite mi consulta mensual».</div>
                <div><code>/memoria</code> muestra tus consultas guardadas en ese destino.</div>
                <div><code>/olvidar mensual</code> elimina la consulta «mensual».</div>
                <div><code>/herramientas</code> muestra las herramientas disponibles.</div>
              </div>
              <p className={css.help}>
                «El mes pasado» se ajusta al mes en que hagas la consulta.
                Si se elimina un destino, se borran las consultas guardadas allí.
              </p>
            </details>
            <details className={css.fold}>
              <summary>Consumo y actividad</summary>
              <Usage data={data} />
            </details>
            {role === 'OWNER' && data.admin === true && <AssistantImprovements orgId={orgId} userId={userId} />}
          </>
        )}
    </section>
  );
}

function DirectChat({ orgName, access, busy, onChange }: {
  orgName: string; access: ReturnType<typeof assistantAccess>; busy: boolean; onChange: (enabled: boolean) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const { direct, canToggleDirect, consented } = access;
  const action = direct ? 'Desactivar chat directo' : 'Activar chat directo';
  return (
    <div className={css.notice}>
      <strong>Chat directo · {direct ? (consented ? 'Activo' : 'En pausa') : 'Desactivado'}</strong>
      <div>Envía textos y audios al bot en privado para trabajar con {orgName}, incluso sin grupos.</div>
      {access.directHint && <div>{access.directHint}</div>}
      <div>
        <Button disabled={busy || !canToggleDirect} danger={direct} onClick={() => setConfirming(true)}>{action}</Button>
      </div>
      <Modal className={css.modeDialog} open={confirming && canToggleDirect} title={action}
        okText={direct ? 'Confirmar desactivación' : 'Confirmar activación'} cancelText="Cancelar"
        okButtonProps={{ danger: direct, disabled: busy || !canToggleDirect }}
        onCancel={() => setConfirming(false)}
        onOk={() => {
          if (busy || !canToggleDirect) return;
          setConfirming(false);
          onChange(!direct);
        }}>
        <strong>{orgName}</strong>
        {direct ? (
          <p>Se eliminarán las alertas y consultas guardadas en el chat directo. Los formularios de ese chat dejarán de funcionar.</p>
        ) : (
          <>
            <p>El bot procesará los textos y audios que le envíes en privado para esta organización según tu consentimiento.</p>
            <p>Solo puedes tener un chat directo activo. Para usar otra organización, primero desactívalo en la anterior.</p>
          </>
        )}
      </Modal>
    </div>
  );
}

function RouteRow({ route, owner, busy, onMode, onRevoke }: {
  route: AssistantRoute; owner: boolean; busy: boolean;
  onMode: (dedicated: boolean) => void; onRevoke: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const name = routeName(route);
  const current = routeMode(route);
  const dedicated = route.dedicated !== true;
  return (
    <div className={css.row}>
      <div>
        <strong>{name}</strong>
        <div className={css.mode} data-dedicated={route.dedicated === true}>{current.label}</div>
      </div>
      {owner && (
        <div className={css.routeActions}>
          <Button disabled={busy} aria-label={`${current.action} en ${name}`} onClick={() => setConfirming(true)}>
            {current.action}
          </Button>
          <Popconfirm title="Revocar acceso de Telegram" styles={{ root: { maxWidth: 'min(360px, 92vw)' } }}
            description={`${name}. Se borrarán las consultas guardadas en este destino, se cancelarán los gastos tradicionales sin confirmar y se pedirá renovar el consentimiento.`}
            okText="Revocar" cancelText="Cancelar" onConfirm={onRevoke}>
            <Button danger disabled={busy} aria-label={`Revocar ${name}`}>Revocar</Button>
          </Popconfirm>
          <Modal open={confirming} title={current.action} className={css.modeDialog}
            okText="Confirmar cambio" cancelText="Cancelar" okButtonProps={{ disabled: busy }}
            onCancel={() => setConfirming(false)}
            onOk={() => {
              if (busy) return;
              setConfirming(false);
              onMode(dedicated);
            }}>
            <strong>{name}</strong>
            <p>{routeMode({ dedicated }).description}</p>
            {dedicated && <p>Si también hablan de otros asuntos aquí, esos mensajes podrán enviarse a los modelos de IA y generar consumo.</p>}
            <p>Al cambiar qué mensajes se procesan, cada usuario de la organización deberá renovar su consentimiento en Ajustes.</p>
          </Modal>
        </div>
      )}
    </div>
  );
}

function NumberField({ field, label }: { field: AssistantLimit; label: string }) {
  return (
    <Form.Item name={field} label={label} required validateDebounce={300} className={css.number}
      rules={[{ validator: async (_, v: NumberDraft) => { assistantNumber(field, v); } }]}>
      <CalculationInput label={label} limits={assistantLimits[field]} inForm aria-required />
    </Form.Item>
  );
}

function OrganizationForm({ data, busy, onSave }: SettingsProps & { onSave: (draft: ConfigDraft) => void }) {
  const [form] = Form.useForm<ConfigDraft>();
  const { config, models, members } = data;
  const enabled = Form.useWatch('enabled', form) ?? config.enabled;
  return (
    <Form<ConfigDraft> form={form} name="assistant-org" layout="vertical" disabled={busy} requiredMark={false}
      initialValues={{ ...config, budget: config.monthlyLimitMicros / 1_000_000 }}
      onFinish={onSave} className={css.form}>
      <Form.Item name="enabled" valuePropName="checked">
        <Switch checkedChildren="Activado" unCheckedChildren="Desactivado" aria-label="Activar asistente para la organización" />
      </Form.Item>
      <p className={css.help}>
        Los participantes del grupo podrán ver los formularios. Cada usuario debe aceptar el envío de sus datos.
        Cambiar modelos, destinos, modos o retención obliga a renovar el consentimiento.
      </p>
      <Form.Item name="allowedUsers" label="Usuarios autorizados" extra="Vacío permite a todos los miembros con permiso de escritura.">
        <Select mode="multiple" placeholder="Todos los que pueden escribir" optionFilterProp="label" allowClear
          options={members.map((m) => ({ label: m.name, value: m.id }))} />
      </Form.Item>
      {stages.map((stage) => {
        const options = models.filter((m) => m.stage === stage).map((m) => ({ value: m.id, label: modelName(m) }));
        return <div key={stage} className={css.grid}>
          <Form.Item label={stageNames[stage]} name={['providers', stage]}
            rules={[{ required: enabled, message: 'Elige un modelo disponible.' }]}>
            <Select options={options} allowClear placeholder="Elige modelo" notFoundContent="Sin modelos configurados" />
          </Form.Item>
          <Form.Item label={`Respaldo de ${stageNames[stage].toLowerCase()}`} name={['providers', `${stage}Fallback`]}
            dependencies={[['providers', stage]]} rules={[{
              validator: async (_, value: string) => {
                if (value && form.getFieldValue(['providers', stage]) === value) throw new Error('Elige un respaldo distinto del principal.');
              },
            }]}>
            <Select options={[{ value: '', label: 'Sin respaldo' }, ...options]} />
          </Form.Item>
        </div>;
      })}
      <div className={css.grid}>
        <NumberField field="budget" label="Presupuesto mensual (USD)" />
        <NumberField field="dailyLimit" label="Consultas de IA por día" />
        <NumberField field="expiryHours" label="Vigencia del borrador (h)" />
        <NumberField field="retentionHours" label="Retención de transcripciones (h)" />
      </div>
      <p className={css.help}>Un presupuesto de 0 USD solo permite modelos gratuitos. Un audio puede requerir varias consultas.</p>
      <Button htmlType="submit" type="primary">Guardar organización</Button>
    </Form>
  );
}

function PersonalForm({ data, busy, canConsent, onSave }: SettingsProps & {
  canConsent: boolean; onSave: (draft: AssistantPreferences) => void;
}) {
  const { config, personal, models } = data;
  const [aliasError, setAliasError] = useState('');
  const submit = ({ consent, compact, aliases }: PreferencesDraft) => {
    try {
      onSave({ consent, compact, aliases: aliasesRecord(aliases ?? []) });
    } catch (error) {
      setAliasError(error instanceof Error ? error.message : 'Revisa los alias.');
    }
  };
  return (
    <Form<PreferencesDraft> name="assistant-me" layout="vertical" disabled={busy} requiredMark={false}
      initialValues={{ ...personal, aliases: Object.entries(personal.aliases).map(([alias, target]) => ({ alias, target })) }}
      onValuesChange={() => setAliasError('')} onFinish={submit} className={css.form}>
      <div className={css.notice}>
        {stages.map((stage) => {
          const selected = [config.providers[stage], config.providers[`${stage}Fallback` as const]]
            .map((id) => models.find((m) => m.id === id && m.stage === stage));
          return <div key={stage}>
            <strong>{stageNames[stage]}</strong>
            <div>{selected[0] ? modelName(selected[0]) : 'Sin modelo disponible'}</div>
            {selected[1] && <div>Respaldo · {modelName(selected[1])}</div>}
          </div>;
        })}
        <div>
          <strong>Grupos y temas de Telegram</strong>
          {data.routes.length ? data.routes.map((r) => (
            <div key={r.id}>{routeName(r)} · <span className={css.mode} data-dedicated={r.dedicated === true}>{routeMode(r).label}</span></div>
          )) : <div>Sin grupos ni temas autorizados.</div>}
        </div>
        <div><strong>Chat directo.</strong> Al activarlo, el asistente procesará los textos y audios que envíes en privado al bot.</div>
        {data.routes.some((r) => r.dedicated !== true) && (
          <div><strong>Modo normal.</strong> El asistente interviene si lo mencionas, usas <code>/ia</code> o respondes al bot.</div>
        )}
        {data.routes.some((r) => r.dedicated === true) && (
          <div><strong>Modo dedicado.</strong> Se procesarán todos tus textos y audios que reciba el bot en esos destinos, aunque no lo menciones.</div>
        )}
        <div>
          Eco no conserva el audio. {config.retentionHours
            ? `Guarda la transcripción hasta ${config.retentionHours} h.`
            : 'No conserva la transcripción.'} Los formularios que envíes en grupos serán visibles para sus participantes.
        </div>
        <div>
          Al continuar una consulta, el modelo puede recibir el tipo de informe, la duración del período y si
          había filtros en hasta tres consultas recientes. Eco mantiene en privado los resultados y los valores de esos filtros.
        </div>
        <div>
          <strong>PDF en el chat privado.</strong> Eco lee el PDF localmente y no conserva el archivo.{' '}
          {config.retentionHours
            ? 'Pregunta en el pie del PDF o por texto o audio durante los siguientes 15 minutos. Los datos extraídos se guardan cifrados durante ese plazo.'
            : 'La retención está desactivada. Incluye la pregunta en el pie del PDF para recibir la respuesta en el momento.'}
          {' '}Para crear borradores, escribe <code>/importar</code> en el pie del documento.
        </div>
      </div>
      <Form.Item name="consent" valuePropName="checked">
        <Checkbox disabled={busy || (!canConsent && !personal.consent)}>
          Autorizo que el asistente envíe mis textos y audios a los modelos indicados según el modo de cada grupo o tema y en el chat directo si lo activo.
          Al usar <code>/importar</code>, el documento puede enviarse al modelo configurado para su lectura.
        </Checkbox>
      </Form.Item>
      <Form.Item name="compact" valuePropName="checked"><Checkbox>Usar formularios compactos en Telegram</Checkbox></Form.Item>
      <Form.List name="aliases">
        {(fields, { add, remove }) => (
          <div className={css.aliases}>
            <strong>Mis alias</strong>
            <p className={css.help}>Relaciona tus expresiones con nombres que ya existen en Eco.</p>
            {fields.map(({ key, name }) => (
              <div className={css.alias} key={key}>
                <Form.Item name={[name, 'alias']}><Input aria-label={`Alias ${name + 1}`} placeholder="gym" maxLength={80} /></Form.Item>
                <Form.Item name={[name, 'target']}><Input aria-label={`Nombre en Eco ${name + 1}`} placeholder="Gimnasio" maxLength={100} /></Form.Item>
                <Button type="text" aria-label={`Quitar alias ${name + 1}`} icon={<X size={16} />} onClick={() => remove(name)} />
              </div>
            ))}
            {aliasError && <div role="alert" className={css.help}>{aliasError}</div>}
            <Button type="dashed" disabled={busy || fields.length >= 100} icon={<Plus size={16} />}
              onClick={() => add({ alias: '', target: '' })}>Añadir alias</Button>
          </div>
        )}
      </Form.List>
      <Button htmlType="submit" type="primary">Guardar preferencias</Button>
    </Form>
  );
}

function Usage({ data }: { data: AssistantSettingsData }) {
  const { usage, config, admin } = data;
  return (
    <div>
      <div className={css.grid}>
        <div className={css.notice}>
          <span>{admin ? 'Gasto estimado del mes' : 'Mi gasto estimado del mes'}</span>
          <strong>{dollars(usage.monthMicros)}{admin && ` de ${dollars(config.monthlyLimitMicros)}`}</strong>
        </div>
        <div className={css.notice}>
          <span>{admin ? 'Consultas de hoy' : 'Mis consultas de hoy'}</span>
          <strong>{usage.today}{admin && ` de ${config.dailyLimit}`}</strong>
        </div>
      </div>
      {!usage.recent.length && <p className={css.help}>Sin actividad registrada.</p>}
      {usage.recent.map((event, i) => (
        <div key={`${event.createdAt}-${i}`} className={css.row}>
          <div>
            <strong>{event.stage === 'speech' ? 'Transcripción' : 'Interpretación'} · {event.model}</strong>
            <div>{formatRelativeDate(event.createdAt)}{event.elapsedMs != null && ` · ${event.elapsedMs} ms`}</div>
            {event.error && <div>Error · {event.error}</div>}
          </div>
          <span>{dollars(event.costMicros)}</span>
        </div>
      ))}
    </div>
  );
}
