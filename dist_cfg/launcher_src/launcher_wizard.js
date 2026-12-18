'use strict';

const { app } = require('electron');

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');

const log = require('electron-log');

const { config } = require('./launcher_config');
const { gui } = require('./launcher_gui');
const { writePath } = require('./write_path');
const springDownloader = require('./spring_downloader');
const { wizard } = require('./launcher_wizard_util');
const launcher = require('./engine_launcher');
const fsUtils = require('./fs_utils');
const updater = require('./updater');
const { Updater : WizardUpdater } = require('./worker/updater');

const path7za = require('7zip-bin').path7za;

let mainWindow;

async function checkPathForProblems() {
	const is_ascended = await wizard.is_ascended();
	let proposed_dir = writePath;
	for (let i = 0; i < 3; i++) {
		const { path: selected_dir, canceled } = await wizard.dir_picker(proposed_dir);
		if (canceled) {
			app.quit();
			return false;
		}
		// Verify there's no engineers in the way
		const asciiRegex = /^[\x00-\x7F]*$/;
		const noEngineers = asciiRegex.test(selected_dir);
		// No engineers? No problem
		if (noEngineers) {
			config.setConfigField('write_path', selected_dir);
			return true;
		}

		let errMsg = '';
		if (!noEngineers) {
			errMsg = 'The selected path contains non-english characters. This may cause problems. \n\nPlease select a different directory.';
		} else if (is_ascended) {
			errMsg = 'The selected path is not writable. \n\nPlease select a different directory.';
		} else {
			errMsg = 'The selected path is not writable. \n\nPlease select a different directory, or run the launcher as administrator.';
		}

		const { confirmed: retry } = await wizard.showError(
			'Invalid folder selected', errMsg,
			'Select different folder', 'Quit');

		if (!retry) {
			app.quit();
			return false;
		}

		proposed_dir = selected_dir;
	}
}

class Wizard extends EventEmitter {
	constructor(mainWindow) {
		super();

		this.mainWindow = mainWindow;

		this.steps = [];
		this.started = false;

		this.isActive = false;
	}

	async generateSteps() {
		const steps = [];

		if (process.platform === 'win32' && !await wizard.is_ascended()) {
			steps.push({
				name: 'uac',
				action: async () => {
					const { confirmed: allow } = await wizard.showMessage(
						'User Account Control',
						'The launcher can ask you for permissions to make its data folder writable. You will get a UAC prompt if you agree. You can press Cancel to do this manually.',
						'Give permissions',
						'Cancel'
					);
					if (allow) {
						await wizard.ascend();
					}
					return true;
				}
			});
		}
		// The following two functions are identical to the ones in launcher_gui.js
		// In case you want to change them.
		function makeParentDir(filepath) {
			const destinationParentDir = filepath.split(path.sep).slice(0, -1).join(path.sep);
			if (!fs.existsSync(destinationParentDir) ){
				fs.mkdirSync(destinationParentDir, { recursive: true });
			}
		}

		function copyFile(source, target) {
			try {
				fs.copyFileSync(source, target);
			} catch (err) {
				// we don't want to fail on this
				gui.send('error', err.message);
				log.error(`Copy failed: ${err.message}. SOURCE: ${source} -> TARGET: ${target}`);
			}
		}

		// Migrate from old C:/Users/user/Documents/Beyond All Reason/ to new C:/Users/user/AppData/Local/Beyond All Reason/data
		// The old default was <windows documents dir>/Beyond All Reason/ while the new one is <windows appdata>/Beyond All Reason/data
		// So we want to move the content of the old folder to the new one
		// Except for the data folder itself (that would cause infinite recursion)

		// First ensure the old write dir exists
		// We will only migrate if the old directory exists
		if (process.platform === 'win32' && fs.existsSync(config.old_default_write_path)
				&& !fs.existsSync(path.join(config.old_default_write_path, '.migrated'))) {

			steps.push({
				name: 'migration',
				action: () => {
					if (!fs.existsSync(writePath)) {
						log.info(`Creating new write path: ${writePath}`);
						fs.mkdirSync(writePath, { recursive: true });
					}
					// Then check if the new folder is already in use
					if (fsUtils.isEmptyDir(writePath)) {
						gui.send('dl-started', 'migration');

						// if it is - it's safe to assume that it has not been used yet and copy old files over
						const fileList = fsUtils.getFiles(config.old_default_write_path);

						const totalFiles = fileList.length;
						var filesCopied = 0;
						var failedCopy = false;
						log.info(`Attempting to migrate ${totalFiles} files from ${config.old_default_write_path} to ${writePath}`);
						fileList.forEach((filePath) => {
							const targetPath = filePath.replace(config.old_default_write_path, writePath);
							log.info(`${filePath} -> ${targetPath}`);
							makeParentDir(targetPath);
							try {
								copyFile(filePath, targetPath);
								filesCopied++;
								gui.send('dl-progress', 'migration', filesCopied / totalFiles * 100, totalFiles);
							} catch (err) {
								// we don't want to fail on this
								gui.send('error', err.message);
								log.error(`Failed to migrate: ${filePath} -> ${targetPath} ${err.message}`);
								failedCopy = true;
							}
						});

						// Make sure that we have actually copied something over, and that we haven't failed to copy anything
						// If so, mark the old directory as already migrated
						// Otherwise we will reattempt the copy next time
						if (filesCopied > 0 && !failedCopy) {
							// Make a lockfile so we don't have to go through this again
							log.info(`Marking ${config.old_default_write_path} as migrated`);
							fs.writeFileSync(path.join(config.old_default_write_path, '.migrated'), 'Spring Launcher migrated this folder');
						}
						gui.send('dl-finished', 'migration');
						return true;
					} else {
						log.info(`Migration skipped because ${writePath} is not empty`);
						return true;
					}
				}
			});
		}

		steps.push({
			name: 'start_download',
			action: () => {
				springDownloader.start();
				return true;
			}
		});

		let wasStarted = false;
		function startGame() {
			if (wasStarted) {
				log.error('Game already started, cannot start again');
				return;
			}
			log.info('Starting the game from wizard');
			wasStarted = true;
			launcher.launch().then(() => {
				app.quit();
			});
		}

		config.downloads.resources.forEach((resource) => {
			if (resource.destination != null && path.isAbsolute(resource.destination)) {
				throw new Error('resource destination cannot be absolute');
			}
			const resourcePath = path.join(writePath, resource.destination);
			if (!fs.existsSync(resourcePath)) {
				let url;
				if (typeof resource.url === 'string') {
					url = resource.url;
				} else {
					const platform = process.platform;
					url = resource.url[platform];
				}
				steps.push({
					name: `download_${resource.destination}`,
					item: resource.destination,
					action: async () => {
						let showErr = true;
						let isExtracted = false;
						let isDownloaded = false;
						while (true) {
							const { failed, msg } = await wizard.download(
								`Downloading ${resource.destination}`, resource.destination, resource.optional, showErr,
								async () => {
									try {
										isDownloaded = isDownloaded || await springDownloader.downloadResource(resource);
										if (resource.extract && !isExtracted) {
											await springDownloader.extractResource(resource, path7za);
											isExtracted = true;
										}
										return { success: true };
									} catch (err) {
										log.error(`Failed to download resource ${resource.destination}: ${err}`);
										return { success: false, msg: err.message };
									}
								}
							);
							if (failed && resource.optional) {
								gui.send('dl-failed', resource.destination, 'Download failed, but resource is optional. Continuing.');
								return true;
							} else if (failed) {
								if (msg.includes('disk space')) {
									const { confirmed: retry } = await wizard.showError(
										'Disk space error', 'Not enough disk space to download and extract file. Please free some space and try again.',
										'Retry download', 'Cancel');
									if (!retry) {
										app.quit();
										return false;
									}
								} else {
									// TODO: Only offer this option if we detect that the engine failed to start
									const { confirmed: retryDisk } = await wizard.showError(
										'Download failed', 'Download failed: ' + msg + '.', 'Change download location', 'Retry download');
									if (retryDisk) {
										const newPath = await checkPathForProblems();
										if (newPath) {
											springDownloader.stop();
											wizard.setEnabled(false);

											// We remove the file that may have been possibly partially downloaded to the bad location
											// If it was fully downloaded, there is no harm in redoing this small download.
											try {
												fs.unlinkSync(resourcePath);
											} catch (err) {
												log.error(`Failed to remove ${resourcePath}: ${err}`);
											}

											this.steps = await this.generateSteps();
											return false;
										}
									}
								}
								showErr = false;
							} else {
								return true;
							}
						}
					}
				});
			}
		});

		const updateSteps = JSON.parse(JSON.stringify(config.launcher_update));
		if (updateSteps) {
			async function performUpdate() {
				// appimage:// is not a real registered protocol; normalize to https://
				// so electron-updater's underlying client can fetch the manifest.
				const originalGetFeedURL = updater.getFeedURL.bind(updater);
				updater.getFeedURL = () => {
					const feedURL = originalGetFeedURL();
					if (feedURL?.startsWith('appimage://')) {
						return feedURL.replace('appimage://', 'https://');
					}
					return feedURL;
				};

				return await new Promise((resolve) => {
					let settled = false;
					const finish = (ok) => {
						if (settled) {
							return;
						}
						settled = true;
						resolve(ok);
					};

					try {
						updater.on('update-not-available', () => {
							finish(false);
						});
						updater.on('update-available', () => {
							wizard.setLabel('launcher_update', 'Downloading launcher update');

							Promise.resolve(updater.downloadUpdate()).catch((error) => {
								log.error(error == null ? 'unknown error' : (error.stack || error).toString());
								gui.send('dl-failed', 'autoupdate', 'Launcher update failed, starting anyway.');
								finish(false);
							});
						});

						updater.on('download-progress', (d) => {
							log.info(`Self-download progress: ${d.percent}`);
							gui.send('dl-progress', 'autoupdate', d.percent);
						});
						updater.on('update-downloaded', () => {
							gui.send('dl-finished', 'autoupdate');
							log.info('Self-update downloaded, quitting and installing...');
							setImmediate(() => updater.quitAndInstall(config.silent, true));
							finish(true);
						});
						updater.on('error', (error) => {
							log.error(error == null ? 'unknown error' : (error.stack || error).toString());
							gui.send('dl-failed', 'autoupdate', 'Launcher update failed, starting anyway.');
							finish(false);
						});

						Promise.resolve(updater.checkForUpdates()).catch((error) => {
							log.error(error == null ? 'unknown error' : (error.stack || error).toString());
							gui.send('dl-failed', 'autoupdate', 'Launcher update failed, starting anyway.');
							finish(false);
						});
					} catch (error) {
						log.error(error == null ? 'unknown error' : (error.stack || error).toString());
						gui.send('dl-failed', 'autoupdate', 'Launcher update failed, starting anyway.');
						finish(false);
					}
				});
			}

			const isDev = process.env.NODE_ENV === 'development';
			updateSteps.forEach((step) => {
				step.action = async () => {
					wizard.setEnabled(false);
					if (isDev) {
						wizard.nextStep();
						return false;
					}

					// remove the timeout for the actual self update
					wizard.setInProgress(true);
					const started = await performUpdate();
					if (started) {
						// Make sure that the following steps are not
						// executed until we quit.
						wizard.setEnabled(false);
						return false;
					}
					return true;
				};
			});

			// Start the download before we show the update steps so the game
			// downloads in the background and we have it ready to go after.
			steps.push({
				name: 'start_update_downloads',
				action: () => {
					wizard.setInProgress(false);
					if (!config.no_downloads) {
						springDownloader.downloadAllImages().then(() => {
							const springName = config.downloads.engines[config.downloads.engines.length - 1];
							return launcher.maybeSetConfigEngine(springName);
						}).then(() => {
							const springName = config.downloads.engines[config.downloads.engines.length - 1];
							return springDownloader.downloadEngine(springName);
						}).catch((error) => {
							log.error(`Failed to download assets for ${
								config.title}: ${error}`);
							gui.send('error', `Failed to download assets: ${error}.` +
								'You might be missing some images in game');
						});
					}
					return true;
				}
			});

			// Self-update steps go after that
			updateSteps.forEach((step) => {
				steps.push(step);
			});
		}

		config.downloads.engines.forEach((engineName) => {
			steps.push({
				name: `engine_${engineName}`,
				action: () => {
					gui.send('dl-started', engineName);
					log.info(`Checking engine: ${engineName}.`);
					return launcher.maybeSetConfigEngine(engineName).then(() => {
						return springDownloader.downloadEngine(engineName);
					}).then(() => {
						gui.send('dl-finished', engineName);
						return true;
					}).catch(err => {
						log.error(`Failed to download engine ${engineName}: ${err}`);
						gui.send('error', `Failed to download engine: ${err}`);
						gui.send('dl-failed', engineName, err);
						throw err;
					});
				}
			});
		});

		steps.push({
			name: 'start_spring',
			action: () => {
				gui.send('launch-started');
				setTimeout(() => {
					startGame();
				}, 1000);
				return true;
			}
		});

		return steps;
	}

	async runSteps() {
		while (this.steps.length > 0) {
			const step = this.steps[0];
			log.info(`Step: ${JSON.stringify(step)}`);
			const promise = wizard.blanket(
				step.name,
				step.item ? () => step.action(step.item) : step.action
			);
			let shouldProceed = await promise;
			if (shouldProceed) {
				wizard.nextStep();
				// Might have been changed during the execution of the step
				if (this.steps[0] === step) {
					this.steps.shift();
				}
			}
		}
	}

	async handleConfigUpdate() {
		try {
			// if no_downloads is set, there is no point in checking for udpates
			const shouldUpdate = !config.no_downloads && await (new WizardUpdater()).checkForUpdates();
			if (!shouldUpdate) {
				return;
			}
			this.isActive = true;
			wizard.setEnabled(true);
			gui.show('label');
			const isDev = process.env.NODE_ENV === 'development';
			wizard.setInProgress(isDev);
			// this.steps = [{
			// 	name: 'config_update',
			// 	action: async () => {
			// 		if (isDev) {
			// 			wizard.nextStep();
			// 			return;
			// 		}
			// 		await (new WizardUpdater()).doUpdate();
			// 		return false;
			// 	}
			// }];
			// await this.runSteps();
			await wizard.blanket('config_update', async () => {
				if (isDev) {
					wizard.nextStep();
					return;
				}
				await (new WizardUpdater()).doUpdate();
			});
		} catch (error) {
			log.error(`Failed to handle config update: ${error}`);
		} finally {
			this.isActive = false;
		}
	}

	async handleLauncherUpdate() {
		this.isActive = true;
		wizard.setEnabled(true);
		this.steps = await this.generateSteps();
		await this.runSteps();
		wizard.setEnabled(false);
		this.isActive = false;
	}

	isActiveWizard() {
		return this.isActive;
	}
}

function makeWizard(mainWindow) {
	return new Wizard(mainWindow);
}

module.exports = {
	Wizard: makeWizard
};
