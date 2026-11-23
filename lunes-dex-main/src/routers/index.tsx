import type { ReactElement } from 'react'
import { Route, Routes } from 'react-router-dom'

import Home from 'pages/home'
import Pool from 'pages/pool'
import AsymmetricPool from 'pages/pool/asymmetric'
import Pools from 'pages/pools'
import Staking from 'pages/staking'
import Rewards from 'pages/rewards'
import Listing from 'pages/listing'
import Governance from 'pages/governance'
import Landing from 'pages/landing'
import Spot from 'pages/spot'
import Copytrade from 'pages/copytrade'
import SocialTrade from 'pages/social'
import SocialProfile from 'pages/social/Profile'
import SocialSettings from 'pages/social/settings'
import BotRegistry from 'pages/social/BotRegistry'
import Docs from 'pages/docs'
import Affiliates from 'pages/affiliates'
import ProtocolStats from 'pages/protocolStats'
import StrategyMarketplace from 'pages/strategies'
import StrategyDetail from 'pages/strategies/Detail'
import AgentDashboard from 'pages/agent'
import AgentGetStarted from 'pages/agents/GetStarted'
import NotFound from 'pages/notFound'
import Activity from 'pages/activity'
import Faucet from 'pages/faucet'
import { FEATURE_FLAGS, type FeatureFlags } from '../config/featureFlags'
import { enabledRoutePaths } from './routeModes'

// Element per path. Which paths are registered (and which mode owns each) is
// decided by the table in ./routeModes; a disabled mode's routes are not
// registered, so its URLs fall through to the not-found route.
const ELEMENTS: Record<string, ReactElement> = {
  '/': <Landing />,
  '/swap': <Home />,
  '/trade': <Home />,
  '/pool': <Pool />,
  '/pool/asymmetric': <AsymmetricPool />,
  '/pools': <Pools />,
  '/liquidity': <Pools />,
  '/staking': <Staking />,
  '/stake': <Staking />,
  '/rewards': <Rewards />,
  '/community': <Rewards />,
  '/listing': <Listing />,
  '/governance': <Governance />,
  '/spot': <Spot />,
  '/spot/copytrade': <Copytrade />,
  '/social': <SocialTrade />,
  '/social/profile/:id': <SocialProfile />,
  '/social/settings': <SocialSettings />,
  '/social/bots': <BotRegistry />,
  '/docs': <Docs />,
  '/affiliates': <Affiliates />,
  '/referral': <Affiliates />,
  '/protocol-stats': <ProtocolStats />,
  '/strategies': <StrategyMarketplace />,
  '/strategies/:id': <StrategyDetail />,
  '/agent': <AgentDashboard />,
  '/agents/get-started': <AgentGetStarted />,
  '/activity': <Activity />,
  '/faucet': <Faucet />
}

const AppRoutes = ({ flags = FEATURE_FLAGS }: { flags?: FeatureFlags }) => {
  return (
    <Routes>
      {enabledRoutePaths(flags).map(path => (
        <Route key={path} path={path} element={ELEMENTS[path]} />
      ))}
      <Route path="*" element={<NotFound />} />
    </Routes>
  )
}

export default AppRoutes
