import { mount } from 'svelte';
import '../index';
import Workbench from './Workbench.svelte';

const target = document.getElementById('app');
if (!target) throw new Error('#app is missing from index.html');
mount(Workbench, { target });
