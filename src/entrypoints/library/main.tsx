import { installSyncWakeups } from '@/sync/triggers';
import { mountPage } from '@/runtime/mount-page';
import { LibraryPage, createLibraryRuntime } from '@/runtime/library-page';

installSyncWakeups();
const owner = createLibraryRuntime();
window.addEventListener('pagehide', event => { if (!event.persisted) owner.dispose(); });
mountPage(<LibraryPage owner={owner} />, { welcome: true });
