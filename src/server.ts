/**
 * server.ts — HTTP server entry point.
 *
 * Startup:
 *   node --env-file=.env src/server.ts
 */

import { createServer } from 'node:http';
import { config } from './config.ts';
import { loadAssetManifest } from './lib/assets.ts';
import { NO_STORE } from './lib/http.ts';
import { Router } from './lib/router.ts';
import type { Handler } from './lib/router.ts';

import { handleLogin, handleRegister, handleLogout, handleLang } from './handlers/auth.ts';
import { handleFeed } from './handlers/feed.ts';
import { handleLive } from './handlers/live.ts';
import { handleChannel } from './handlers/channel.ts';
import { handleAdmin } from './handlers/admin.ts';
import {
  handleCinema,
  handleCinemaPlayer,
  handleCinemaMedia,
  handleCinemaCreate,
  handleCinemaDelete,
} from './handlers/cinema.ts';
import { handleManifest, handleServiceWorker } from './handlers/pwa.ts';
import {
  handleVideo,
  handleAudio,
  handleMediaVideo,
  handleMediaAudio,
  handleThumb,
} from './handlers/video.ts';
import { handleDownload, handlePlay } from './handlers/api-media.ts';
import {
  handleSidebarMode,
  handlePoliticsPreference,
  handleStatus,
  handleFeedCards,
} from './handlers/api-feed.ts';
import {
  handleLiveChannels,
  handleLiveCheck,
  handleLiveHeartbeat,
  handleLiveSwitch,
  handleLiveStatus,
  handleLiveStream,
} from './handlers/api-live.ts';
import {
  handleAddChannel,
  handleSetChannelDisplayName,
  handleSetChannelAutoDownload,
  handleSetChannelGuestVisible,
  handleSetChannelRssEnabled,
  handleSetChannelLiveEnabled,
  handleSetLiveSettings,
  handleSetChannelTags,
  handleDeleteTag,
  handleReorderTag,
  handleReorderChannel,
} from './handlers/admin/channels.ts';
import {
  handleAddVideo,
  handleVideoJob,
  handleAdminDeleteVideoFiles,
  handleAdminDeleteVideo,
  handleAdminDeleteJob,
  handleAdminResetVideoStatus,
} from './handlers/admin/media.ts';
import { handleAdminSetUserRole } from './handlers/admin/users.ts';
import {
  handleSetShortsCleaner,
  handleWorkerLimits,
  handleSetWorkerLimits,
} from './handlers/admin/worker.ts';

type RouteMethod = 'get' | 'post';

interface RouteConfig {
  method: RouteMethod;
  path: string;
  handler: Handler;
}

const routes: RouteConfig[] = [
  { method: 'get', path: '/live', handler: handleLive },
  { method: 'get', path: '/live/stream', handler: handleLiveStream },
  { method: 'get', path: '/live/hls/index.m3u8', handler: handleLiveStream },
  { method: 'get', path: '/live/hls/init.mp4', handler: handleLiveStream },
  { method: 'get', path: '/live/hls/segment.m4s', handler: handleLiveStream },
  { method: 'get', path: '/api/live/status', handler: handleLiveStatus },
  { method: 'post', path: '/api/live/switch', handler: handleLiveSwitch },
  { method: 'post', path: '/api/live/check', handler: handleLiveCheck },
  { method: 'get', path: '/cinema', handler: handleCinema },
  { method: 'get', path: '/cinema/v/:id', handler: handleCinemaPlayer },
  { method: 'get', path: '/cinema/media/:id', handler: handleCinemaMedia },
  { method: 'post', path: '/api/admin/cinema/video', handler: handleCinemaCreate },
  { method: 'post', path: '/api/admin/cinema/video/delete', handler: handleCinemaDelete },
  // PWA
  { method: 'get', path: '/manifest.webmanifest', handler: handleManifest },
  { method: 'get', path: '/sw.js', handler: handleServiceWorker },

  // Auth
  {
    method: 'get',
    path: '/login',
    handler: handleLogin,
  },
  {
    method: 'post',
    path: '/login',
    handler: handleLogin,
  },
  {
    method: 'get',
    path: '/register',
    handler: handleRegister,
  },
  {
    method: 'post',
    path: '/register',
    handler: handleRegister,
  },
  {
    method: 'post',
    path: '/logout',
    handler: handleLogout,
  },
  {
    method: 'get',
    path: '/lang/:code',
    handler: handleLang,
  },

  // Feed
  {
    method: 'get',
    path: '/',
    handler: handleFeed,
  },
  {
    method: 'get',
    path: '/feed',
    handler: handleFeed,
  },
  {
    method: 'get',
    path: '/feed/:tag',
    handler: handleFeed,
  },

  // Channel/admin
  {
    method: 'get',
    path: '/channel/:id',
    handler: handleChannel,
  },
  {
    method: 'get',
    path: '/admin',
    handler: handleAdmin,
  },

  // Player pages
  {
    method: 'get',
    path: '/v/:id',
    handler: handleVideo,
  },
  {
    method: 'get',
    path: '/a/:id',
    handler: handleAudio,
  },

  // Raw media — Node authorizes, nginx serves via X-Accel-Redirect
  {
    method: 'get',
    path: '/media/v/:id',
    handler: handleMediaVideo,
  },
  {
    method: 'get',
    path: '/media/a/:id',
    handler: handleMediaAudio,
  },
  {
    method: 'get',
    path: '/t/:id',
    handler: handleThumb,
  },

  // API
  {
    method: 'get',
    path: '/api/live/channels',
    handler: handleLiveChannels,
  },
  {
    method: 'post',
    path: '/api/live/heartbeat',
    handler: handleLiveHeartbeat,
  },
  {
    method: 'post',
    path: '/api/feed/politics',
    handler: handlePoliticsPreference,
  },
  {
    method: 'post',
    path: '/api/download',
    handler: handleDownload,
  },
  {
    method: 'post',
    path: '/api/play',
    handler: handlePlay,
  },
  {
    method: 'post',
    path: '/api/sidebar/mode',
    handler: handleSidebarMode,
  },
  {
    method: 'post',
    path: '/api/channel',
    handler: handleAddChannel,
  },
  {
    method: 'post',
    path: '/api/video',
    handler: handleAddVideo,
  },
  { method: 'get', path: '/api/admin/video/job/:id', handler: handleVideoJob },
  {
    method: 'post',
    path: '/api/channel/display-name',
    handler: handleSetChannelDisplayName,
  },
  {
    method: 'post',
    path: '/api/channel/tags',
    handler: handleSetChannelTags,
  },
  {
    method: 'post',
    path: '/api/channel/auto-download',
    handler: handleSetChannelAutoDownload,
  },
  {
    method: 'post',
    path: '/api/channel/guest-visible',
    handler: handleSetChannelGuestVisible,
  },
  {
    method: 'post',
    path: '/api/channel/rss-enabled',
    handler: handleSetChannelRssEnabled,
  },
  { method: 'post', path: '/api/channel/live-enabled', handler: handleSetChannelLiveEnabled },
  { method: 'post', path: '/api/admin/live/settings', handler: handleSetLiveSettings },
  { method: 'post', path: '/api/admin/shorts-cleaner', handler: handleSetShortsCleaner },
  { method: 'get', path: '/api/admin/worker-limits', handler: handleWorkerLimits },
  { method: 'post', path: '/api/admin/worker-limits', handler: handleSetWorkerLimits },
  {
    method: 'post',
    path: '/api/channel/reorder',
    handler: handleReorderChannel,
  },
  {
    method: 'post',
    path: '/api/tag/reorder',
    handler: handleReorderTag,
  },
  {
    method: 'post',
    path: '/api/tag/delete',
    handler: handleDeleteTag,
  },
  {
    method: 'post',
    path: '/api/admin/video/files/delete',
    handler: handleAdminDeleteVideoFiles,
  },
  {
    method: 'post',
    path: '/api/admin/video/delete',
    handler: handleAdminDeleteVideo,
  },
  {
    method: 'post',
    path: '/api/admin/job/delete',
    handler: handleAdminDeleteJob,
  },
  {
    method: 'post',
    path: '/api/admin/video/status/reset',
    handler: handleAdminResetVideoStatus,
  },
  {
    method: 'post',
    path: '/api/admin/user/role',
    handler: handleAdminSetUserRole,
  },
  {
    method: 'get',
    path: '/api/status',
    handler: handleStatus,
  },
  {
    method: 'get',
    path: '/api/feed/cards',
    handler: handleFeedCards,
  },
];

export function createAppRouter(): Router {
  const router = new Router();
  for (const route of routes) router[route.method](route.path, route.handler);
  return router;
}

export function createAppServer(router = createAppRouter()) {
  loadAssetManifest(config.ASSET_MANIFEST_PATH);
  return createServer((req, res) => {
    router.dispatch(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain', 'Cache-Control': NO_STORE });
        res.end('Internal server error');
      }
    });
  });
}

if (import.meta.main) {
  const server = createAppServer();
  server.listen(config.PORT, config.HOST, () => {
    console.log(`server listening on ${config.HOST}:${config.PORT}`);
  });
}
