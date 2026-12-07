#!/usr/bin/env python3
"""Deploy the existing Deskany Compose stack using the AWS CLI. No SDK required."""
import argparse, base64, hashlib, json, pathlib, subprocess, tarfile, tempfile

ROOT = pathlib.Path(__file__).resolve().parents[3]
p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--profile', default='deskany')
p.add_argument('--region', default='ap-southeast-2')
p.add_argument('--stack-name', default='deskany-relay')
a = p.parse_args()

def aws(*args):
    result = subprocess.run(['aws', *args, '--region', a.region, '--profile', a.profile, '--output', 'json'], check=True, text=True, capture_output=True)
    return json.loads(result.stdout) if result.stdout.strip() else {}

def ref(name): return {'Ref': name}

def main():
    identity = aws('sts', 'get-caller-identity')
    bucket = f'deskany-relay-artifacts-{identity["Account"]}-{a.region}'
    existing = aws('cloudformation', 'list-stacks', '--stack-status-filter', 'CREATE_COMPLETE', 'CREATE_IN_PROGRESS', 'UPDATE_COMPLETE', 'ROLLBACK_COMPLETE')['StackSummaries']
    if any(s['StackName'] == a.stack_name for s in existing):
        raise SystemExit('Stack already exists; use the documented SSM update workflow instead of recreating it.')
    vpcs = aws('ec2', 'describe-vpcs', '--filters', 'Name=is-default,Values=true')['Vpcs']
    if not vpcs: raise SystemExit('A default VPC is required; no resources created.')
    vpc = vpcs[0]['VpcId']
    subnets = aws('ec2', 'describe-subnets', '--filters', f'Name=vpc-id,Values={vpc}')['Subnets']
    subnet = next(s['SubnetId'] for s in subnets if s['MapPublicIpOnLaunch'])
    ami = aws('ssm', 'get-parameter', '--name', '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64')['Parameter']['Value']
    aws('s3api', 'create-bucket', '--bucket', bucket, '--create-bucket-configuration', f'LocationConstraint={a.region}')
    aws('s3api', 'put-public-access-block', '--bucket', bucket, '--public-access-block-configuration', 'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true')
    aws('s3api', 'put-bucket-encryption', '--bucket', bucket, '--server-side-encryption-configuration', json.dumps({'Rules':[{'ApplyServerSideEncryptionByDefault':{'SSEAlgorithm':'AES256'}}]}))
    aws('s3api', 'put-bucket-policy', '--bucket', bucket, '--policy', json.dumps({'Version':'2012-10-17','Statement':[{'Effect':'Deny','Principal':'*','Action':'s3:*','Resource':[f'arn:aws:s3:::{bucket}',f'arn:aws:s3:::{bucket}/*'],'Condition':{'Bool':{'aws:SecureTransport':'false'}}}]}))
    with tempfile.TemporaryDirectory(prefix='deskany-aws-') as temp:
        archive = pathlib.Path(temp)/'relay.tar.gz'
        with tarfile.open(archive, 'w:gz') as tar:
            for name in ['package.json','package-lock.json','compose.yaml','relay','server/coturn','server/deployment/aws/refresh-turn-cert.sh']:
                path=ROOT/name
                if path.is_dir():
                    for item in path.rglob('*'):
                        if item.is_file() and 'test' not in item.relative_to(path).parts:tar.add(item,arcname=str(item.relative_to(ROOT)))
                else:tar.add(path,arcname=name)
            tar.add(ROOT/'server/deployment/aws/compose.override.yaml',arcname='compose.override.yaml')
        digest=hashlib.sha256(archive.read_bytes()).hexdigest()
        aws('s3api','put-object','--bucket',bucket,'--key','relay.tar.gz','--body',str(archive),'--server-side-encryption','AES256')
        resources={
          'Address':{'Type':'AWS::EC2::EIP','Properties':{'Domain':'vpc'}},
          'Firewall':{'Type':'AWS::EC2::SecurityGroup','Properties':{'GroupDescription':'Deskany public TLS and authenticated TURN; no SSH or Node ingress','VpcId':vpc,'SecurityGroupIngress':[{'IpProtocol':proto,'FromPort':lo,'ToPort':hi,'CidrIp':'0.0.0.0/0'} for proto,lo,hi in [('tcp',80,80),('tcp',443,443),('tcp',3478,3478),('udp',3478,3478),('tcp',5349,5349),('udp',49160,49260)]]}},
          'Role':{'Type':'AWS::IAM::Role','Properties':{'AssumeRolePolicyDocument':{'Version':'2012-10-17','Statement':[{'Effect':'Allow','Principal':{'Service':'ec2.amazonaws.com'},'Action':'sts:AssumeRole'}]},'ManagedPolicyArns':['arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore'],'Policies':[{'PolicyName':'DeskanyBootstrap','PolicyDocument':{'Version':'2012-10-17','Statement':[{'Effect':'Allow','Action':'s3:GetObject','Resource':f'arn:aws:s3:::{bucket}/relay.tar.gz'},{'Effect':'Allow','Action':'ssm:PutParameter','Resource':f'arn:aws:ssm:{a.region}:{identity["Account"]}:parameter/deskany/relay/access-key'}]}}]}},
          'Profile':{'Type':'AWS::IAM::InstanceProfile','Properties':{'Roles':[ref('Role')]}},
          'Server':{'Type':'AWS::EC2::Instance','Properties':{'ImageId':ami,'InstanceType':'t3.micro','IamInstanceProfile':ref('Profile'),'SubnetId':subnet,'SecurityGroupIds':[ref('Firewall')],'MetadataOptions':{'HttpTokens':'required','HttpPutResponseHopLimit':1},'BlockDeviceMappings':[{'DeviceName':'/dev/xvda','Ebs':{'VolumeSize':16,'VolumeType':'gp3','Encrypted':True,'DeleteOnTermination':True}}],'Tags':[{'Key':'Name','Value':'deskany-relay'},{'Key':'Application','Value':'Deskany'}]}},
          'Association':{'Type':'AWS::EC2::EIPAssociation','Properties':{'AllocationId':{'Fn::GetAtt':['Address','AllocationId']},'InstanceId':ref('Server')}}
        }
        # Leave IMDS credentials unreachable from the relay bridge containers (hop limit 1).
        script=(ROOT/'server/deployment/aws/bootstrap.sh').read_text()
        script=script.replace('set -euo pipefail',f'set -euo pipefail\nARTIFACT_BUCKET={bucket}\nAWS_REGION={a.region}\nPUBLIC_IP=${{Address}}',1)
        # Escape Bash expansions that CloudFormation would otherwise interpret.
        import re
        script=re.sub(r'\$\{(?!Address\})([^}]+)\}',r'${!\1}',script)
        resources['Server']['Properties']['UserData']={'Fn::Base64':{'Fn::Sub':script}}
        template={'AWSTemplateFormatVersion':'2010-09-09','Description':'Deskany signaling and TURN on one encrypted, SSM-managed EC2 server','Resources':resources,'Outputs':{'InstanceId':{'Value':ref('Server')},'PublicIP':{'Value':ref('Address')},'RelayURL':{'Value':{'Fn::Join':['',['wss://',{'Fn::Join':['-',{'Fn::Split':['.',ref('Address')]}]},'.sslip.io/relay']]}},'ArtifactBucket':{'Value':bucket},'SourceSHA256':{'Value':digest}}}
        template_path=pathlib.Path(temp)/'stack.json';template_path.write_text(json.dumps(template))
        aws('cloudformation','validate-template','--template-body',f'file://{template_path}')
        result=aws('cloudformation','create-stack','--stack-name',a.stack_name,'--template-body',f'file://{template_path}','--capabilities','CAPABILITY_IAM','--tags','Key=Application,Value=Deskany')
        print(json.dumps({'StackId':result['StackId'],'ArtifactBucket':bucket,'SourceSHA256':digest},indent=2),flush=True)
        # Wait only for infrastructure; bootstrap and public protocol checks are separate.
        aws('cloudformation','wait','stack-create-complete','--stack-name',a.stack_name)
        outputs=aws('cloudformation','describe-stacks','--stack-name',a.stack_name)['Stacks'][0]['Outputs']
        instance_id=next(out['OutputValue'] for out in outputs if out['OutputKey']=='InstanceId')
        aws('ec2','modify-instance-credit-specification','--instance-credit-specifications',f'InstanceId={instance_id},CpuCredits=standard')
        for out in outputs:
            if out['OutputKey']=='PublicIP':
                print('Relay URL: wss://'+out['OutputValue'].replace('.','-')+'.sslip.io/relay')
        print(json.dumps(outputs,indent=2))

if __name__=='__main__':
    try:main()
    except subprocess.CalledProcessError as error:
        print(error.stderr)
        raise SystemExit(error.returncode)
