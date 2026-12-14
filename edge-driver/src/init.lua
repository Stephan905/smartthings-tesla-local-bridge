local Driver = require('st.driver')
local caps = require('st.capabilities')

local discovery = require('discovery')
local lifecycles = require('lifecycles')
local commands = require('commands')

local driver = Driver(
  'smartthings-tesla-local-bridge',
  {
    discovery = discovery.start,
    lifecycle_handlers = lifecycles,
    supported_capabilities = {
      caps.switch,
      caps.temperatureMeasurement,
      caps.thermostatHeatingSetpoint,
      caps.lock,
      caps.battery,
      caps.switchLevel,
      caps.refresh
    },
    capability_handlers = {
      [caps.switch.ID] = {
        [caps.switch.commands.on.NAME] = commands.handle_switch,
        [caps.switch.commands.off.NAME] = commands.handle_switch
      },
      [caps.thermostatHeatingSetpoint.ID] = {
        [caps.thermostatHeatingSetpoint.commands.setHeatingSetpoint.NAME] = commands.handle_set_heating_setpoint
      },
      [caps.switchLevel.ID] = {
        [caps.switchLevel.commands.setLevel.NAME] = commands.handle_set_level
      },
      [caps.lock.ID] = {
        [caps.lock.commands.lock.NAME] = commands.handle_lock,
        [caps.lock.commands.unlock.NAME] = commands.handle_lock
      },
      [caps.refresh.ID] = {
        [caps.refresh.commands.refresh.NAME] = commands.handle_refresh
      }
    }
  }
)

driver:run()
