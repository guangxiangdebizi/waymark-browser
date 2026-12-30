import type { Site } from './rawManifest.js';

/**
 * The WebArena sites as data. Question: what does one site need so that the same code can start a copy, tell that it is
 * ready, point it at its own address, log the benchmark's account in, and read what an attempt changed? Invariant:
 * nothing outside this table knows a site by name; a site that lacks an entry here (or an image in the site lock) is a
 * missing dependency, never a special case in the code.
 *
 * Sources, all of web-arena-x/webarena@dce04686: environment_docker/README.md (archives, ports, run command, base-URL
 * commands), README.md (the seven site addresses, shopping_admin and wikipedia with a path), browser_env/env_config.py
 * (accounts), browser_env/auto_login.py (login pages and the page that shows a login holds). The Postmill form fields
 * come from Postmill's own templates (templates/user/login.html.twig). `checked` says how far an entry was tried:
 * "substitute" = against the test site of this repository only; "none" = written from the sources, never run. No entry
 * has been run against the real image yet.
 */

export interface FormLogin {
  /** The page with the login form; its form is the one that holds the password field, with all its hidden inputs. */
  page: string;
  username_field: string;
  password_field: string;
  extra: Record<string, string>;
  account: { username: string; password: string };
  /** auto_login.py's own test that the login holds: this page answers 200 without leaving its path and has the text. */
  holds: { path: string; contains: string };
}

export interface SiteSpec {
  site: Site;
  /** The published archive (README "Individual Website"), its tag after `docker load`, and its size (author's Drive page, 2026-12-28). */
  archive: { file: string; tag: string; bytes: number | null; mirrors: string[] } | null;
  /** Why this site has no single-container copy, when it has none. */
  not_deployable: string | null;
  container_port: number;
  /** Arguments after the image name. */
  command: string[];
  /** Read-only host data the container needs (name of the lock entry that holds the host path -> path inside). */
  data_mount: { target: string } | null;
  /** Path that belongs to the site's address in the task texts (official SHOPPING_ADMIN and WIKIPEDIA have one). */
  base_path: string;
  ready: { path: string; marker: string; timeout_ms: number };
  /** Commands run in every new copy before it is used ({origin}: the copy's public address, no trailing slash). */
  configure: string[][];
  login: FormLogin | null;
  /** Form fields that differ in every rendering of the same form (CSRF tokens): left out when two requests are compared. */
  volatile_fields: string;
  /** POST addresses that only read, unless the body matches `unless` (they are not business writes). */
  read_posts: Array<{ path: string; unless: string | null }>;
  /** How the environment reads the site's own data (webarena/evidence.ts); null: no business evidence for this site yet. */
  evidence: 'postmill' | null;
  checked: 'substitute' | 'none';
}

const CMU = 'http://metis.lti.cs.cmu.edu/webarena-images';
const drive = (id: string) => `https://drive.google.com/file/d/${id}/view?usp=sharing`;
const magentoBase = (port: string, extra: string[][]): string[][] => [
  ['/var/www/magento2/bin/magento', 'setup:store-config:set', `--base-url=${port}`],
  ['mysql', '-u', 'magentouser', '-pMyPassword', 'magentodb', '-e', `UPDATE core_config_data SET value="${port}/" WHERE path = "web/secure/base_url";`],
  ...extra,
  ['/var/www/magento2/bin/magento', 'cache:flush']
];

export const SITE_SPECS: Readonly<Record<Site, SiteSpec>> = Object.freeze({
  reddit: {
    site: 'reddit',
    archive: { file: 'postmill-populated-exposed-withimg.tar', tag: 'postmill-populated-exposed-withimg', bytes: 53_435_097_088, mirrors: [drive('17Qpp1iu_mPqzgO_73Z9BnFjHrzmX9DGf'), 'https://archive.org/download/webarena-env-forum-image', `${CMU}/postmill-populated-exposed-withimg.tar`] },
    not_deployable: null, container_port: 80, command: [], data_mount: null, base_path: '',
    ready: { path: '/login', marker: 'name="_csrf_token"', timeout_ms: 300_000 },
    configure: [],
    login: {
      page: '/login', username_field: '_username', password_field: '_password', extra: { _remember_me: 'on' },
      account: { username: 'MarvelsGrantMan136', password: 'test1234' }, holds: { path: '/user/MarvelsGrantMan136/account', contains: 'Delete' }
    },
    volatile_fields: '(^|\\[)_?(csrf_)?token\\]?$', read_posts: [], evidence: 'postmill', checked: 'substitute'
  },
  shopping: {
    site: 'shopping',
    archive: { file: 'shopping_final_0712.tar', tag: 'shopping_final_0712', bytes: 67_575_898_112, mirrors: [drive('1gxXalk9O0p9eu1YkIJcmZta1nvvyAJpA'), 'https://archive.org/download/webarena-env-shopping-image', `${CMU}/shopping_final_0712.tar`] },
    not_deployable: null, container_port: 80, command: [], data_mount: null, base_path: '',
    ready: { path: '/customer/account/login/', marker: 'name="login[username]"', timeout_ms: 600_000 },
    configure: magentoBase('{origin}', []),
    login: { page: '/customer/account/login/', username_field: 'login[username]', password_field: 'login[password]', extra: {}, account: { username: 'emma.lopez@gmail.com', password: 'Password.123' }, holds: { path: '/wishlist/', contains: '' } },
    volatile_fields: '^form_key$', read_posts: [], evidence: null, checked: 'none'
  },
  shopping_admin: {
    site: 'shopping_admin',
    archive: { file: 'shopping_admin_final_0719.tar', tag: 'shopping_admin_final_0719', bytes: 9_640_032_256, mirrors: [drive('1See0ZhJRw0WTTL9y8hFlgaduwPZ_nGfd'), 'https://archive.org/download/webarena-env-shopping-admin-image', `${CMU}/shopping_admin_final_0719.tar`] },
    not_deployable: null, container_port: 80, command: [], data_mount: null, base_path: '/admin',
    ready: { path: '/admin', marker: 'name="login[username]"', timeout_ms: 600_000 },
    configure: magentoBase('{origin}', [
      ['php', '/var/www/magento2/bin/magento', 'config:set', 'admin/security/password_is_forced', '0'],
      ['php', '/var/www/magento2/bin/magento', 'config:set', 'admin/security/password_lifetime', '0']
    ]),
    login: { page: '/admin', username_field: 'login[username]', password_field: 'login[password]', extra: {}, account: { username: 'admin', password: 'admin1234' }, holds: { path: '/admin/dashboard', contains: 'Dashboard' } },
    volatile_fields: '^form_key$', read_posts: [], evidence: null, checked: 'none'
  },
  gitlab: {
    site: 'gitlab',
    archive: { file: 'gitlab-populated-final-port8023.tar', tag: 'gitlab-populated-final-port8023', bytes: 77_755_595_776, mirrors: [drive('19W8qM0DPyRvWCLyQe0qtnCWAHGruolMR'), 'https://archive.org/download/webarena-env-gitlab-image', `${CMU}/gitlab-populated-final-port8023.tar`] },
    not_deployable: null, container_port: 8023, command: ['/opt/gitlab/embedded/bin/runsvdir-start'], data_mount: null, base_path: '',
    ready: { path: '/users/sign_in', marker: 'name="user[login]"', timeout_ms: 1_200_000 },
    // external_url's port is also the port nginx listens on inside the container unless listen_port says otherwise.
    configure: [
      ['sed', '-i', "s|^external_url.*|external_url '{origin}'\\nnginx['listen_port'] = 8023|", '/etc/gitlab/gitlab.rb'],
      ['gitlab-ctl', 'reconfigure']
    ],
    login: { page: '/users/sign_in', username_field: 'user[login]', password_field: 'user[password]', extra: { 'user[remember_me]': '0' }, account: { username: 'byteblaze', password: 'hello1234' }, holds: { path: '/-/profile', contains: '' } },
    volatile_fields: '^authenticity_token$', read_posts: [{ path: '^/api/graphql$', unless: '\\bmutation\\b' }], evidence: null, checked: 'none'
  },
  wikipedia: {
    site: 'wikipedia',
    archive: { file: 'wikipedia_en_all_maxi_2022-05.zim', tag: 'ghcr.io/kiwix/kiwix-serve:3.3.0', bytes: 95_199_730_590, mirrors: [drive('1Um4QLxi_bGv5bP6kt83Ke0lNjuV9Tm0P'), 'https://archive.org/download/webarena-env-wiki-image', `${CMU}/wikipedia_en_all_maxi_2022-05.zim`] },
    not_deployable: null, container_port: 80, command: ['wikipedia_en_all_maxi_2022-05.zim'], data_mount: { target: '/data' }, base_path: '/wikipedia_en_all_maxi_2022-05/A/User:The_other_Kiwix_guy/Landing',
    ready: { path: '/wikipedia_en_all_maxi_2022-05/A/User:The_other_Kiwix_guy/Landing', marker: 'Wikipedia', timeout_ms: 180_000 },
    configure: [], login: null, volatile_fields: '(?!)', read_posts: [], evidence: null, checked: 'none'
  },
  map: {
    site: 'map', archive: null,
    not_deployable: 'the map front end is a docker compose project inside the authors\' AMI and needs a separate tile, geocoding and routing backend (about 180 GB); no single image is published',
    container_port: 3000, command: [], data_mount: null, base_path: '',
    ready: { path: '/', marker: 'OpenStreetMap', timeout_ms: 600_000 },
    configure: [], login: null, volatile_fields: '(?!)', read_posts: [], evidence: null, checked: 'none'
  }
});
