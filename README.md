# DESCRIPTION
This is a simple backuper for linux VPS. 
It backups a database and directories and uploads to a cloud service.

# INSTALLATION

## Requirements
- NODEJS
- SUPERVISOR
- ZIP (Optional, if you don´t want to backup a folder)
- RCLONE (Optional, if you don´t want to upload to cloud)

## Install
```bash
cd /var
git clone https://github.com/natopedroso/backuper
cd backuper
node install.js
```

On Linux, run `sudo node install.js` to register the process with system Supervisor.
Each installation directory gets its own stable Supervisor program name, config file
in `/etc/supervisor/conf.d/`, and log files in `/var/log/`. Running the installer
again in the same directory updates that instance. An existing legacy
`backuper.conf` is reused when it points to the same directory.

## Configure
```bash
cp config.js.example config.js
nano config.js
```
Configure the config.js file with your data.

## Ignore files/folders in folder backups
If you need to ignore files or folders when creating zip backups, create a `.ignore` file in the project root (`backuper/.ignore`).

Example:
```bash
# files
*.log
*.tmp

# folders
node_modules
cache
```

## SUPERVISOR CONFIG

The installer prints the generated instance name and the commands to register it
manually if it was run without root privileges. Run `supervisorctl status` to see
all installed instances. Use the printed instance name with `supervisorctl restart`.

# USING RCLONE

## TUNELLING WITH PUTTY
The tunneling is necessary to get the authorization code from rclone.
```bash
53682:localhost:53682
```

## Install Rclone
```bash
sudo apt-get install rclone
```


## Configure Rclone
```bash
rclone config
```
- enter the name;
- keep every string empty
- no to advanced
- yes auto config 
- enter on link that will appear (CHECK THE PORT with the one you tunelled)
- authorize via browser
- no to advanced
- yes to confirm
- done

## Put the following code on your config.json file
```javascript
config: {
    ...
    rclone: {
        name: 'yourrclonename',
        path: '/path/to/your/folder'
    }
    ...
}
```





