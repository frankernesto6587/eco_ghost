import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { App, Avatar, Drawer, Dropdown, Form, Input, Modal, Select, Tooltip, type MenuProps } from 'antd';
import {
  ArrowLeftRight, Building2, Check, ChevronsUpDown, CircleDollarSign, ClipboardCheck,
  Ellipsis, HandCoins, LayoutGrid, LineChart, LogIn, LogOut, Menu, Moon,
  PanelLeftClose, PanelLeftOpen, Plus, Settings, Sun, Tags, UserRound, Wallet,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CURRENCIES } from '@ecoghost/shared';
import { useAuthStore, useUIStore } from '@/store';
import { useAuth } from '@/hooks/useAuth';
import { useIsMobile } from '@/hooks/useIsMobile';
import { usePermissions } from '@/hooks/usePermissions';
import { useApprovalCounts } from '@/hooks/useApprovalCounts';
import { authService } from '@/services/auth.service';
import { organizationsService } from '@/services/organizations.service';
import { APP_NAME } from '@/lib/constants';
import css from './AppLayout.module.css';

function Brand() {
  return (
    <Link to="/dashboard" className={css.brand} aria-label="eco, inicio">
      <svg viewBox="0 0 32 32" aria-hidden="true" width="30" height="30">
        <path d="M5 24v-8m7 8V9m7 15V13m7 11V6" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" />
      </svg>
      <span>{APP_NAME}</span>
    </Link>
  );
}

export function AppLayout() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { message } = App.useApp();

  const { user, currentOrg, organizations } = useAuthStore();
  const { logout } = useAuth();
  const { sidebarCollapsed, toggleSidebar, isDark, setThemeMode, setIsMobile } = useUIStore();
  const { canWrite, canApprove } = usePermissions();
  const countsQuery = useApprovalCounts();
  const approvalCounts = canWrite && countsQuery.isSuccess ? countsQuery.data : undefined;
  // Quien aprueba ve lo que espera revision; quien anota, lo que le rechazaron.
  const approvalBadge = canApprove ? approvalCounts?.toReview ?? 0 : approvalCounts?.mine.rejected ?? 0;
  const setCurrentOrg = useAuthStore((state) => state.setCurrentOrg);
  const isMobile = useIsMobile();
  const [navDrawerOpen, setNavDrawerOpen] = useState(false);

  const queryClient = useQueryClient();

  const [createOrgOpen, setCreateOrgOpen] = useState(false);
  const [joinOrgOpen, setJoinOrgOpen] = useState(false);
  const [createOrgForm] = Form.useForm<{ name: string; baseCurrency: string }>();
  const [joinOrgForm] = Form.useForm<{ token: string }>();

  const createOrgMutation = useMutation({
    mutationFn: (payload: { name: string; baseCurrency: string }) =>
      organizationsService.create(payload),
    onSuccess: async () => {
      setCreateOrgOpen(false);
      createOrgForm.resetFields();
      message.success('Organización creada');
      // Refresh profile to get updated org list
      try {
        const { user: freshUser, organizations: freshOrgs } = await authService.getProfile();
        const tokens = useAuthStore.getState().tokens;
        if (tokens) {
          useAuthStore.getState().setAuth(freshUser, tokens, freshOrgs);
          // Switch to the newly created org (last in list)
          const newOrg = freshOrgs[freshOrgs.length - 1];
          if (newOrg) useAuthStore.getState().setCurrentOrg(newOrg);
        }
      } catch { /* profile refresh failed, will catch on next page load */ }
    },
    onError: () => {
      message.error('Error al crear organización');
    },
  });

  const joinOrgMutation = useMutation({
    mutationFn: (token: string) => organizationsService.join(token),
    onSuccess: async (org: { id: string; name: string; slug: string; plan: string; baseCurrency: string }) => {
      setJoinOrgOpen(false);
      joinOrgForm.resetFields();
      message.success(`Te uniste a "${org.name}"`);
      // Refresh profile to get updated org list
      try {
        const { user: freshUser, organizations: freshOrgs } = await authService.getProfile();
        const tokens = useAuthStore.getState().tokens;
        if (tokens) {
          useAuthStore.getState().setAuth(freshUser, tokens, freshOrgs);
          // Switch to the joined org
          const joined = freshOrgs.find((o) => o.id === org.id);
          if (joined) useAuthStore.getState().setCurrentOrg(joined);
        }
      } catch { /* profile refresh failed */ }
      queryClient.invalidateQueries();
      navigate('/dashboard');
    },
    onError: () => {
      message.error('Token inválido o ya eres miembro');
    },
  });

  const handleSwitchOrg = useCallback(
    (org: typeof organizations[number]) => {
      setCurrentOrg(org);
      queryClient.invalidateQueries();
      navigate('/dashboard');
    },
    [setCurrentOrg, queryClient, navigate],
  );

  const orgMenuItems: MenuProps['items'] = useMemo(
    () => [
      ...organizations.map((org) => ({
        key: org.id,
        label: org.name,
        icon: org.id === currentOrg?.id ? <Check size={16} /> : undefined,
        onClick: () => handleSwitchOrg(org),
      })),
      { type: 'divider' as const },
      {
        key: 'join-org',
        label: 'Unirse a organización',
        icon: <LogIn size={16} />,
        onClick: () => setJoinOrgOpen(true),
      },
      {
        key: 'create-org',
        label: 'Nueva organización',
        icon: <Plus size={16} />,
        onClick: () => setCreateOrgOpen(true),
      },
    ],
    [organizations, currentOrg, handleSwitchOrg],
  );

  const userMenuItems: MenuProps['items'] = useMemo(
    () => [
      {
        key: 'profile',
        icon: <UserRound size={16} />,
        label: t('nav.settings'),
        onClick: () => navigate('/settings'),
      },
      { type: 'divider' as const },
      {
        key: 'logout',
        icon: <LogOut size={16} />,
        label: 'Cerrar sesión',
        danger: true,
        onClick: () => logout(),
      },
    ],
    [t, navigate, logout],
  );

  useEffect(() => setIsMobile(isMobile), [isMobile, setIsMobile]);
  useEffect(() => {
    setNavDrawerOpen(false);
    window.scrollTo(0, 0);
  }, [location.pathname, currentOrg?.id]);

  const primary = [
    { path: '/dashboard', label: t('nav.dashboard'), icon: LayoutGrid },
    { path: '/transactions', label: t('nav.transactions'), icon: ArrowLeftRight },
    { path: '/accounts', label: t('nav.accounts'), icon: Wallet },
    { path: '/analysis', label: t('nav.analytics'), icon: LineChart },
    { path: '/debts', label: t('nav.debts'), icon: HandCoins },
  ];
  const manage = [
    ...(canWrite ? [{ path: '/approvals', label: t('nav.approvals'), icon: ClipboardCheck }] : []),
    ...(canApprove ? [{ path: '/rates', label: t('nav.rates'), icon: CircleDollarSign }] : []),
    { path: '/categories', label: t('nav.categories'), icon: Tags },
    { path: '/organization', label: t('nav.organization'), icon: Building2 },
  ];
  const compact = sidebarCollapsed && !isMobile;
  const themeLabel = isDark ? 'Cambiar a tema claro' : 'Cambiar a tema oscuro';
  const initials = user?.name.trim().split(/\s+/).slice(0, 2).map((word) => word[0]).join('').toUpperCase();
  const themeButton = (
    <button className={css.iconButton} aria-label={themeLabel} title={themeLabel}
      onClick={() => setThemeMode(isDark ? 'light' : 'dark')}>
      {isDark ? <Sun size={18} /> : <Moon size={18} />}
    </button>
  );
  const orgButton = (
    <Dropdown menu={{ items: orgMenuItems }} trigger={['click']} placement={isMobile ? 'bottomRight' : 'bottomLeft'}>
      <button className={css.orgButton} aria-label={`Cambiar organización, ${currentOrg?.name ?? ''}`}>
        <Building2 size={17} />
        <span>{currentOrg?.name ?? 'Organización'}</span>
        <ChevronsUpDown size={15} />
      </button>
    </Dropdown>
  );
  const profile = (
    <Dropdown menu={{ items: userMenuItems }} trigger={['click']} placement={isMobile ? 'bottomRight' : 'topLeft'}>
      <button className={css.profile} aria-label={`Menú de ${user?.name ?? 'usuario'}`}>
        <Avatar src={user?.avatarUrl} size={32}>{initials}</Avatar>
        <span className={css.userName}>{user?.name}</span>
        <Ellipsis size={17} />
      </button>
    </Dropdown>
  );
  const navLink = ({ path, icon: Icon, label }: typeof primary[number]) => (
    <Tooltip key={path} title={compact ? label : null} placement="right">
      <NavLink to={path} aria-label={label} className={css.navLink} onClick={() => setNavDrawerOpen(false)}>
        <Icon size={18} strokeWidth={1.8} />
        <span className={css.linkText}>{label}</span>
        {path === '/approvals' && approvalBadge > 0 && <span className={css.badge}>{approvalBadge}</span>}
      </NavLink>
    </Tooltip>
  );
  const navigation = (
    <nav className={css.navigation} aria-label="Principal">
      {primary.map(navLink)}
      <div className={css.divider} />
      {manage.map(navLink)}
      <div className={css.settings}>
        {navLink({ path: '/settings', icon: Settings, label: t('nav.settings') })}
        {!isMobile && themeButton}
      </div>
    </nav>
  );

  return (
    <div className={`${css.shell} ${compact ? css.compact : ''}`}>
      {isMobile ? (
        <>
          <header className={css.mobileHead}>
            <Brand />
            {orgButton}
            {themeButton}
            {profile}
          </header>
          <nav className={css.tabBar} aria-label="Accesos rápidos">
            {primary.slice(0, 3).map(({path, label, icon: Icon}) => (
              <NavLink key={path} to={path}>
                <Icon size={20} />
                {label}
              </NavLink>
            ))}
            <button aria-expanded={navDrawerOpen} onClick={() => setNavDrawerOpen(true)}
              className={!primary.slice(0, 3).some((item) => item.path === location.pathname) ? css.moreActive : ''}>
              <Menu size={20} />Más
              {approvalBadge > 0 && <span className={css.badge}>{approvalBadge}</span>}
            </button>
          </nav>
          <Drawer open={navDrawerOpen} onClose={() => setNavDrawerOpen(false)} placement="right"
            title="Menú" width="min(320px, 92vw)" styles={{ body: { padding: 12 } }}>
            {navigation}
          </Drawer>
        </>
      ) : (
        <aside className={css.sidebar}>
          <div className={css.brandRow}>
            <Brand />
            <button className={css.iconButton} onClick={toggleSidebar} aria-expanded={!compact}
              aria-label={compact ? 'Ampliar menú' : 'Contraer menú'}>
              {compact ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
            </button>
          </div>
          {orgButton}
          {navigation}
          {profile}
        </aside>
      )}
      <main className={css.content}>
        <Outlet key={currentOrg?.id} />
      </main>
      {/* Join Organization Modal */}
      <Modal
        open={joinOrgOpen}
        title="Unirse a organización"
        onCancel={() => {
          setJoinOrgOpen(false);
          joinOrgForm.resetFields();
        }}
        onOk={() => joinOrgForm.validateFields().then((v) => joinOrgMutation.mutate(v.token))}
        okText="Unirse"
        cancelText="Cancelar"
        confirmLoading={joinOrgMutation.isPending}
        destroyOnHidden
      >
        <Form form={joinOrgForm} layout="vertical" preserve={false}>
          <Form.Item
            name="token"
            label="Código de invitación"
            rules={[{ required: true, message: 'Pegue el código de invitación' }]}
          >
            <Input placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" style={{ fontFamily: 'monospace' }} />
          </Form.Item>
        </Form>
      </Modal>

      {/* Create Organization Modal */}
      <Modal
        open={createOrgOpen}
        title="Nueva organización"
        onCancel={() => {
          setCreateOrgOpen(false);
          createOrgForm.resetFields();
        }}
        onOk={() => createOrgForm.validateFields().then((v) => createOrgMutation.mutate(v))}
        okText="Crear"
        cancelText="Cancelar"
        confirmLoading={createOrgMutation.isPending}
        destroyOnHidden
      >
        <Form form={createOrgForm} layout="vertical" preserve={false} initialValues={{ baseCurrency: 'USD' }}>
          <Form.Item
            name="name"
            label="Nombre"
            rules={[{ required: true, message: 'Ingrese el nombre' }, { min: 2, message: 'Minimo 2 caracteres' }]}
          >
            <Input placeholder="Mi organización" />
          </Form.Item>
          <Form.Item
            name="baseCurrency"
            label="Moneda base"
            rules={[{ required: true, message: 'Seleccione moneda' }]}
          >
            <Select
              options={CURRENCIES.map((c) => ({
                label: `${c.symbol} ${c.name} (${c.code})`,
                value: c.code,
              }))}
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
