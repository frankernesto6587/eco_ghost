import { useLayoutEffect, useMemo } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfigProvider, App as AntApp } from 'antd';
import { BrowserRouter } from 'react-router-dom';
import { getAntdTheme } from './theme/antd-theme';
import { AppRoutes } from './routes';
import { ErrorBoundary } from './components/feedback';
import { EcoBackground } from './components/background/EcoBackground';
import { useUIStore } from './store/ui.store';
import esES from 'antd/locale/es_ES';
import { applyPalette } from './theme/palette';
import './i18n';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      // Los movimientos tambien entran por Telegram y desde otro dispositivo:
      // al volver a la pestaña hay que releer, no seguir con lo cacheado.
      refetchOnWindowFocus: true,
      staleTime: 60 * 1000,
    },
  },
});

function App() {
  const isDark = useUIStore((s) => s.isDark);
  const themeConfig = useMemo(() => getAntdTheme(isDark), [isDark]);

  useLayoutEffect(() => applyPalette(isDark), [isDark]);

  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ConfigProvider theme={themeConfig} locale={esES}>
          <AntApp>
            <BrowserRouter>
              <EcoBackground />
              <AppRoutes />
            </BrowserRouter>
          </AntApp>
        </ConfigProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export default App;
