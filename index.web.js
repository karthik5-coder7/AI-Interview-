import { AppRegistry } from 'react-native';
import App from './App';
import { keepWarm, warmUp } from './src/api';

/*
 * Wake the backend as soon as the page script loads, before React mounts,
 * so the free-host cold start overlaps with the app starting up instead of
 * landing on the user's first question.
 */
warmUp();

keepWarm();

const appName = 'AIInterviewApp';

AppRegistry.registerComponent(appName, () => App);

const rootTag = document.getElementById('root');

AppRegistry.runApplication(appName, {
  rootTag,
});
