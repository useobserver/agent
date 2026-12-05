output "instance_id" {
  description = "The agent's instance."
  value       = oci_core_instance.agent.id
}

output "logs" {
  description = "Where to read the install output and the agent's logs. The stack adds no SSH key and no inbound rule."
  value       = "Install output: Compute, Instances, observer-agent, Console history. Agent logs (sudo journalctl -u observer-agent -f) need a shell: the Bastion service or your own SSH access."
}
