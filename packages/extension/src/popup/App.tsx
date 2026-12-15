import { HashRouter, Routes, Route, useLocation } from 'react-router-dom'
import { HomeNew } from './pages/HomeNew'
import { AddCMSPage } from './pages/AddCMS'
import { AccountsPage } from './pages/Accounts'
import { HistoryPage } from './pages/History'
import { AboutPage } from './pages/About'
import { AuthorizeOriginPage } from './pages/AuthorizeOrigin'

function AppRoutes() {
  const { pathname } = useLocation()
  const isAuthorize = pathname === '/authorize'
  return (
    <div className={isAuthorize ? 'flex flex-col h-screen' : 'flex flex-col h-full min-h-[500px]'}>
      <Routes>
        <Route path="/" element={<HomeNew />} />
        <Route path="/accounts" element={<AccountsPage />} />
        <Route path="/add-cms" element={<AddCMSPage />} />
        <Route path="/history" element={<HistoryPage />} />
        <Route path="/about" element={<AboutPage />} />
        <Route path="/authorize" element={<AuthorizeOriginPage />} />
      </Routes>
    </div>
  )
}

export default function App() {
  return (
    <HashRouter>
      <AppRoutes />
    </HashRouter>
  )
}
