// Observer Agent on a small Linux VM in your own Azure network.
//
// It checks the services it can reach from the subnet you choose and only
// dials out to Observer: no inbound port is open. The key goes to the VM in
// the Custom Script extension's protected settings, which Azure encrypts and
// never returns.
//
// azuredeploy.json is generated from this file (the Deploy to Azure button
// reads the JSON):
//   bicep build main.bicep --outfile azuredeploy.json

metadata description = 'Observer Agent on a small Linux VM in your own Azure network. Outbound only.'

@description('From Observer: Agents, Add agent.')
@secure()
param agentKey string

@description('Leave as is unless Observer told you otherwise.')
param cloudServerUrl string = 'https://use.observer'

@description('Resource ID of a subnet in the virtual network of the services the agent should check. Leave empty to create a new network for the agent.')
param subnetId string = ''

@description('A public IP for outbound traffic; nothing listens on it. Turn it off only when the subnet already has outbound access (a NAT gateway or a firewall).')
param publicIp bool = true

@description('The agent is small; Standard_B1s is enough for most setups.')
@allowed([
  'Standard_B1ls'
  'Standard_B1s'
  'Standard_B1ms'
])
param vmSize string = 'Standard_B1s'

@description('Region. Defaults to the resource group\'s.')
param location string = resourceGroup().location

@description('Azure needs one, but no sign-in port is open. Leave the generated value.')
@secure()
param adminPassword string = 'Obs-${newGuid()}'

var name = 'observer-agent'
var createNetwork = empty(subnetId)
var agentSubnetId = createNetwork ? resourceId('Microsoft.Network/virtualNetworks/subnets', '${name}-vnet', 'agent') : subnetId

// No rules of its own: Azure's defaults deny inbound traffic from the internet.
resource nsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: '${name}-nsg'
  location: location
  properties: {
    securityRules: []
  }
}

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = if (createNetwork) {
  name: '${name}-vnet'
  location: location
  properties: {
    addressSpace: {
      addressPrefixes: [
        '10.250.0.0/24'
      ]
    }
    subnets: [
      {
        name: 'agent'
        properties: {
          addressPrefix: '10.250.0.0/24'
          networkSecurityGroup: {
            id: nsg.id
          }
        }
      }
    ]
  }
}

resource pip 'Microsoft.Network/publicIPAddresses@2024-05-01' = if (publicIp) {
  name: '${name}-ip'
  location: location
  sku: {
    name: 'Standard'
  }
  properties: {
    publicIPAllocationMethod: 'Static'
  }
}

resource nic 'Microsoft.Network/networkInterfaces@2024-05-01' = {
  name: '${name}-nic'
  location: location
  dependsOn: [
    vnet
  ]
  properties: {
    networkSecurityGroup: {
      id: nsg.id
    }
    ipConfigurations: [
      {
        name: 'ipconfig1'
        properties: {
          subnet: {
            id: agentSubnetId
          }
          privateIPAllocationMethod: 'Dynamic'
          publicIPAddress: publicIp ? { id: pip.id } : null
        }
      }
    ]
  }
}

resource vm 'Microsoft.Compute/virtualMachines@2024-07-01' = {
  name: name
  location: location
  properties: {
    hardwareProfile: {
      vmSize: vmSize
    }
    osProfile: {
      computerName: name
      #disable-next-line adminusername-should-not-be-literal
      adminUsername: 'observer'
      adminPassword: adminPassword
    }
    storageProfile: {
      imageReference: {
        publisher: 'Canonical'
        offer: 'ubuntu-24_04-lts'
        sku: 'server'
        version: 'latest'
      }
      osDisk: {
        createOption: 'FromImage'
        deleteOption: 'Delete'
        managedDisk: {
          storageAccountType: 'StandardSSD_LRS'
        }
      }
    }
    networkProfile: {
      networkInterfaces: [
        {
          id: nic.id
          properties: {
            deleteOption: 'Delete'
          }
        }
      ]
    }
  }
}

// Runs once. The install script installs the agent binary as the
// observer-agent systemd service.
resource install 'Microsoft.Compute/virtualMachines/extensions@2024-07-01' = {
  parent: vm
  name: 'observer-agent-install'
  location: location
  properties: {
    publisher: 'Microsoft.Azure.Extensions'
    type: 'CustomScript'
    typeHandlerVersion: '2.1'
    autoUpgradeMinorVersion: true
    protectedSettings: {
      commandToExecute: '{ curl -fsSL --retry 5 https://github.com/useobserver/agent/releases/latest/download/install.sh -o /tmp/observer-install.sh || curl -fsSL --retry 5 https://use.observer/install.sh -o /tmp/observer-install.sh; } && AGENT_KEY=\'${agentKey}\' sh /tmp/observer-install.sh --cloud-url \'${cloudServerUrl}\' && rm -f /tmp/observer-install.sh'
    }
  }
}

output vmName string = vm.name
output logs string = 'az vm run-command invoke -g ${resourceGroup().name} -n ${vm.name} --command-id RunShellScript --scripts "journalctl -u observer-agent -n 100 --no-pager"'
