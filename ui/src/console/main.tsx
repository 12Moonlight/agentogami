import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/mona-sans/wdth.css';
// Persian: Inter and Mona Sans have no Arabic-script glyphs, so Persian text falls through to Vazirmatn (Latin text stays in Inter).
import '@fontsource-variable/vazirmatn';
import '@fontsource-variable/jetbrains-mono';
import '../index.css';
import './console.css';
import { installClickFx } from '../components/ui/clickFx';
import { ConsoleApp } from './ConsoleApp';

// Docker feature step 6: the agent appliance owner's console, a third page of the same build (console.html), served by the
// host at /console (hosts/ui_files.py). It reads only the appliance's own API, with the owner's session.
installClickFx();
ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><ConsoleApp /></React.StrictMode>);
